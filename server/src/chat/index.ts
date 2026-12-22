import type { Response } from 'express';

import { log, errFields } from '../logger.js';
import { many } from '../db/pool.js';
import { chatText, chatTextStream, type ChatMessage, type ContentPart } from '../llm/client.js';
import { readTextUpload, readUpload } from './uploads.js';
import { buildDoorbell } from '../memory/doorbell.js';
import { renderPersona, listPersonaTitles } from '../persona/index.js';
import { runToolPass } from './tools.js';
import { loadContextHistory } from './context.js';
import { buildDriveHints } from '../drives/render.js';
import { processTurnSignals } from '../drives/signals.js';
import { compressOutOfWindow, compressWholeSession } from '../memory/compress/pipeline.js';
import { recall, isExplicitRecall, type RecallResult } from '../memory/recall/index.js';
import { getTimelineLines } from '../memory/timeline/render.js';
import { buildContextBlock, buildIdentityPrompt } from './prompt.js';
import { buildCorrectiveMessage, detectFabrication } from './fabrication.js';
import { getNowSnapshot, renderNowBlock } from '../time/clock.js';
import { getSetting } from '../settings/index.js';
import {
  appendMessage,
  closeSession,
  ensureSession,
  getActorNames,
  recentMessages,
  type ActorNames,
} from './store.js';

/**
 * 对话回路 —— v2 的主循环。
 *
 *   她说话 → 落库（带事件时间）→ 召回 → 装配上下文 → 主模型 → 落库回复
 *                                          ↓
 *                            后台：滑出窗口的对话段 → 自动变成回忆
 *
 * 三条纪律：
 *   1) 压缩与欲望信号都不阻塞她看到回复（纯异步）；
 *   2) 任何后台失败都不影响这一轮对话（记日志，不抛出）；
 *   3) 上下文分两条 system：稳定的身份前缀（吃缓存）+ 动态的记忆块。
 *
 * 两条出口共用同一套准备与收尾：
 *   handleChat       —— 一次性返回（给 curl / 旧前端用）
 *   handleChatStream —— SSE 逐字推送（给新前端用，感知延迟的关键）
 */

export interface ChatAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'file';
}

export interface ChatRequest {
  message: string;
  sessionId?: string;
  endSession?: boolean;
  attachments?: ChatAttachment[];
}

export interface ChatResponse {
  reply: string;
  sessionId: string;
  recalled: { id: string; kind: string; routes: string[]; score: number }[];
  timing: { recallMs: number; llmMs: number; totalMs: number; firstTokenMs?: number };
}

interface PreparedTurn {
  startedAt: number;
  text: string;
  actors: ActorNames;
  sessionId: string;
  recall: RecallResult;
  messages: ChatMessage[];
  /** 这一轮实际注入给模型的全部文本，用来做编造检测 */
  contextText: string;
  timelineLines: number;
  driveHints: string[];
  recallMs: number;
  endSession: boolean;
}

/**
 * 只组装、不调模型、不写库 —— 用来给"上下文预览"接口取证。
 * 林遇要看的就是这个：他每轮到底收到了什么。
 */
export async function previewContext(message: string, sessionIdInput?: string): Promise<{
  messages: ChatMessage[];
  sessionId: string;
  recall: { recalled: number; ids: string[] };
  stats: { totalChars: number; blocks: { name: string; chars: number }[] };
}> {
  const turn = await prepareTurn({ message, sessionId: sessionIdInput, dryRun: true } as ChatRequest & {
    dryRun: boolean;
  });
  const totalChars = turn.messages.reduce(
    (n, m) =>
      n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length),
    0,
  );
  return {
    messages: turn.messages,
    sessionId: turn.sessionId,
    recall: { recalled: turn.recall.recalled.length, ids: turn.recall.recalled.map((r) => r.id) },
    stats: {
      totalChars,
      blocks: [
        { name: 'system（身份 + 人格）', chars: (turn.messages[0]?.content as string)?.length ?? 0 },
        {
          name: '历史消息',
          chars: turn.messages
            .slice(1, -1)
            .reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0),
        },
        {
          name: '这一轮（她的话 + 背景块）',
          chars: (() => {
            const last = turn.messages[turn.messages.length - 1];
            if (!last) return 0;
            return typeof last.content === 'string'
              ? last.content.length
              : JSON.stringify(last.content).length;
          })(),
        },
      ],
    },
  };
}

async function prepareTurn(req: ChatRequest & { dryRun?: boolean }): Promise<PreparedTurn> {
  const startedAt = Date.now();
  const text = (req.message ?? '').trim();
  if (!text) throw new Error('message 不能为空');

  const actors = await getActorNames();
  /*
   * dryRun（上下文预览）**不建会话**。
   *
   * 以前预览也走 ensureSession，于是每点一次"读取提示词"就多一个空会话；
   * 空会话的时间比真实会话新，他醒来发的话就落进了空壳里 ——
   * 微信收到推送、聊天框却看不见。现在预览只借用已有会话，一个都不新建。
   */
  const sessionId = req.dryRun
    ? ((await many<{ id: string }>(`select session_id::text as id from messages group by session_id order by max(event_time) desc limit 1`))[0]?.id ?? '')
    : await ensureSession(req.sessionId);
  if (!req.dryRun) {
    await appendMessage(sessionId, 'user', text, {
      source: 'chat',
      attachments: req.attachments ?? [],
    });
  }

  // 召回（阻塞：向量 + 关键词 + 一次裁决）
  const tRecall = Date.now();
  const rec = await recall(text);
  const recallMs = Date.now() - tRecall;

  /*
   * 近处原文：从最近往回取，**每条都带时间戳**，并且只留 48 小时。
   *
   * 林遇的要求：上下文里每条消息都要能看出是什么时候说的，
   * 否则他会把十天前的话当成"刚说的"（"我替她笑了一晚上"那次就是这样）。
   */
  const history = await loadContextHistory(sessionId, text);

  /*
   * 人格底座**不再每轮注入**。
   *
   * 她的话："他的人格种子档案单开一个人格表分段放进去，在他需要的时候去查就好，
   * 上下文里删掉。" 5,413 字每轮念一遍，他形容成"念碑文"。
   * 现在只在上下文里留一行门牌，内容靠 read_persona 工具取。
   */
  const personaTitles = await listPersonaTitles().catch(() => [] as string[]);
  const messages: ChatMessage[] = [{ role: 'system', content: buildIdentityPrompt(actors) }];
  const [timeline, driveHints, nowSnapshot] = await Promise.all([
    getTimelineLines().catch(() => [] as string[]),
    buildDriveHints().catch(() => [] as string[]),
    getNowSnapshot(),
  ]);

  /* 当前心境：一次性背景，不写历史、不进缓存前缀 */
  const affectBlock = await import('../affect/engine.js')
    .then(async ({ affectBackground }) => {
      const { loadAffect } = await import('../affect/store.js');
      const state = await loadAffect();
      return affectBackground(state, Date.now());
    })
    .catch(() => '');

  // 门铃：只给关键词和编号，不给内容。要看原文他自己用 recall_memory
  const doorbell = buildDoorbell(rec.recalled, text);

  /* 他自己定的闹钟：还没到就递时间+理由，没定就告诉他聊天里也能定 */
  const alarmNote = await import('../wake/alarm.js')
    .then(({ alarmContextNote }) => alarmContextNote())
    .catch(() => '');

  let contextBlock = buildContextBlock({
    timeline,
    driveHints,
    now: renderNowBlock(nowSnapshot),
    affect: affectBlock,
    doorbell: doorbell.block,
    alarm: alarmNote,
  });

  // 人格底座只留门牌：内容按需用 read_persona 取，不再每轮念一遍
  if (personaTitles.length > 0) {
    const block =
      `【你写下的长期设定】${personaTitles.join(' / ')}\n` +
      `（你写过 ${personaTitles.length} 段自己的人格档案，想看时调用 read_persona 查看。）`;
    contextBlock = `${block}\n\n${contextBlock}`;
  }

  // 召回为空时必须**明说**，否则模型会把"没想起"当成"可以自由发挥"。
  // 实测踩过：召回 0 条时他编出了整套病历（乳腺结节 BI-RADS 3类，
  // 而真实记忆是甲状腺 C-TIRADS 2类）。
  if (rec.recalled.length === 0 && isExplicitRecall(text)) {
    const notice =
      '【这一轮你什么相关的记忆都没想起来】\n' +
      '她在问过去的事，但你手上没有任何相关的记忆。\n' +
      '直接说你想不起来，或者只能说到你确实确定的那一层；不要推测、不要补全细节。';
    contextBlock = contextBlock ? `${contextBlock}\n\n${notice}` : notice;
  }

  /*
   * 朋友圈和睡眠都不再自动灌进对话。
   *
   * 林遇的说法：这些"每轮都带上"的东西，让他分不清哪些是她刚说的、
   * 哪些是可以忽略的旧料。所以：
   * · 朋友圈 —— 她提了才用 get_moments 查；她回复了他的动态，留到下次醒来再说
   * · 睡眠 —— 她自己手动记，他想看就用 get_sleep 查
   * 这两块以前每轮都注入，现在一行都不注入。
   */

  /*
   * 他醒来做过的事**不再单列在背景里**。
   *
   * 林遇的原话："不要单列在背景里面，他会觉得不是他做过的事情。"
   * 所以那些动作现在直接写成 assistant 消息，按当时的时间落在对话流里
   * （见 wake/decide.ts）。这里不再重复一份清单。
   */

  const toolPass = await runToolPass(
    [
      ...history.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }) as const),
      // 关键：必须把**当前这句**带上，否则工具路由看的是上一轮的话
      { role: 'user' as const, content: text },
    ],
    doorbell.block,
  ).catch(() => ({ block: '', used: [] as string[] }));
  if (toolPass.block) {
    contextBlock = contextBlock ? `${contextBlock}\n\n${toolPass.block}` : toolPass.block;
    log.info('他查了数据', { tools: toolPass.used });
  }

  /*
   * 动态块放进**最后一条消息内部**，而不是单独一条 system。
   *
   * 为什么：prompt 缓存命中的是"最长的公共前缀"。如果动态块（时间/记忆/底色）
   * 夹在身份之后、历史之前，前缀只能缓存到身份那一段；放到最后一条 user 消息里，
   * 前缀就变成「身份 + 全部历史」，长对话下输入 token 能省一大截。
   * 这是林遇在需求文档里点出来的（实测 API 会回 prompt_cache_hit_tokens，可量化）。
   */

  // 附件：图片走多模态，文本类文件直接读成文字，其它只记名字
  const images: ContentPart[] = [];
  const fileNotes: string[] = [];
  for (const a of req.attachments ?? []) {
    if (a.kind === 'image') {
      const file = await readUpload(a.id).catch(() => null);
      if (file) {
        images.push({
          type: 'image_url',
          image_url: { url: `data:${a.mime || 'image/png'};base64,${file.buf.toString('base64')}` },
        });
        fileNotes.push(`［图片：${a.name}］`);
      }
    } else {
      const txt = await readTextUpload(a.id).catch(() => null);
      if (txt) fileNotes.push(`［文件：${a.name}］\n${txt}`);
      else fileNotes.push(`［文件：${a.name}（这类文件暂时读不了内容）］`);
    }
  }

  const userText =
    (fileNotes.length > 0 ? `${fileNotes.join('\n')}\n\n` : '') +
    text +
    (contextBlock ? `\n\n──── 以下是系统给你的背景，不是她说的 ────\n${contextBlock}` : '');

  const userContent: string | ContentPart[] =
    images.length > 0 ? [{ type: 'text', text: userText }, ...images] : userText;

  for (const m of history) {
    messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
  }
  messages.push({ role: 'user', content: userContent });

  return {
    startedAt,
    text,
    actors,
    sessionId,
    recall: rec,
    messages,
    contextText: messages
      .map((m) =>
        typeof m.content === 'string'
          ? m.content
          : m.content.map((p) => (p.type === 'text' ? p.text : '[图片]')).join('\n'),
      )
      .join('\n'),
    timelineLines: timeline.length,
    driveHints,
    recallMs,
    endSession: Boolean(req.endSession),
  };
}

/**
 * 去掉回复开头模仿出来的时间戳。
 *
 * 实测副作用：上下文里每条历史都带 `[10-23 10:12]` 前缀之后，
 * 模型开始在自己的回复里也写一遍 —— 存进库就变成了脏数据。
 */
function stripLeadingStamp(s: string): string {
  return s.replace(/^\s*[\[（(]?\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}[\]）)]?\s*/u, '').trimStart();
}

/** 共同的收尾：落库回复、派生后台任务、记日志 */
async function finalizeTurn(
  turn: PreparedTurn,
  reply: string,
  timing: { llmMs: number; firstTokenMs?: number },
  reasoning?: string,
): Promise<ChatResponse> {
  /*
   * 这里**不做任何改写**。
   *
   * 试过用一次模型调用把"她"批量改成"你"，被林遇否掉了：
   *   "我要的是真实的对话，不是用工具改过的。如果他改不掉，
   *    那就是提示词或者别的地方出了问题，我们再改。"
   *
   * 对。改出来的句子是系统的，不是他的。人称问题只能在提示词和材料上解决。
   */
  await appendMessage(turn.sessionId, 'assistant', stripLeadingStamp(reply), {
    source: 'chat',
    recalledIds: turn.recall.recalled.map((r) => r.id),
    // 思考链一起存：刷新之后还能展开看当时在想什么
    ...(reasoning && reasoning.trim() ? { reasoning: reasoning.trim() } : {}),
  });

  /*
   * 不再自动压缩成摘要。
   *
   * 原来每轮收尾都会跑 compressOutOfWindow，把对话压成第三人称摘要
   * （「林遇…江瑜…」），于是他的上下文里全是"不像自己说的话"。
   * 林遇定的规矩是：**他的大脑他来做主** —— 记什么、记成摘要还是保原句，
   * 由他自己用 save_memory 决定；每晚醒来时系统提醒他记当天的。
   *
   * 想恢复自动压缩，把下面两行取消注释即可（代码还在）。
   */
  // void compressOutOfWindow(turn.sessionId).catch((err) =>
  //   log.error('后台压缩失败（不影响本轮对话）', errFields(err)),
  // );

  void processTurnSignals(turn.text, reply).catch((err) =>
    log.error('欲望信号处理失败（不影响本轮对话）', errFields(err)),
  );

  if (turn.endSession) {
    await closeSession(turn.sessionId);
    // 同样不自动压缩：这一天的记忆，等他自己决定要不要写、怎么写
    // void compressWholeSession(turn.sessionId).catch((err) =>
    //   log.error('会话收尾压缩失败', errFields(err)),
    // );
  }

  const result: ChatResponse = {
    reply,
    sessionId: turn.sessionId,
    recalled: turn.recall.recalled.map((r) => ({
      id: r.id,
      kind: r.kind,
      routes: r.routes,
      score: r.score,
    })),
    timing: {
      recallMs: turn.recallMs,
      llmMs: timing.llmMs,
      totalMs: Date.now() - turn.startedAt,
      ...(timing.firstTokenMs !== undefined ? { firstTokenMs: timing.firstTokenMs } : {}),
    },
  };

  log.info('对话完成', {
    sessionId: turn.sessionId,
    requestChars: turn.text.length,
    replyChars: reply.length,
    recalled: turn.recall.recalled.length,
    candidates: turn.recall.candidates,
    byRoute: turn.recall.byRoute,
    droppedByCooldown: turn.recall.droppedByCooldown,
    judgeUsed: turn.recall.judgeUsed,
    timelineLines: turn.timelineLines,
    driveHintLines: turn.driveHints,
    ...result.timing,
  });

  return result;
}

export async function handleChat(req: ChatRequest): Promise<ChatResponse> {
  const turn = await prepareTurn(req);

  const tLlm = Date.now();
  let reply = await chatText(turn.messages, {
    endpoint: 'chat',
    temperature: getSetting('chat.temperature', 0.9),
    // 推理型模型会先花一大截预算在思考上（实测 1200 会被吃光、正文为空）
    maxTokens: getSetting('llm.chat_max_tokens', 4000),
    label: 'reply',
  });

  // 编造检测：回复里出现上下文里没有的具体信息（时间/日期/编号）就重写一次。
  // 忘记是遗憾，编造是欺骗——这一条不允许放过。
  const check = detectFabrication(reply, turn.contextText);
  if (check.suspicious.length > 0) {
    log.warn('检测到疑似编造的记忆细节，重写一次', { suspicious: check.suspicious });
    try {
      const corrected = await chatText(
        [...turn.messages, { role: 'assistant', content: reply }, { role: 'user', content: buildCorrectiveMessage(check.suspicious) }],
        { endpoint: 'chat', temperature: 0.5, maxTokens: 3000, label: 'reply-corrected' },
      );
      const recheck = detectFabrication(corrected, turn.contextText);
      if (recheck.suspicious.length === 0) {
        log.info('重写后编造已消除', { before: check.suspicious.length });
        reply = corrected;
      } else {
        log.warn('重写后仍有可疑细节，保留重写版并要求它明说记不清', {
          stillWrong: recheck.suspicious,
        });
        reply = corrected;
      }
    } catch (err) {
      log.error('重写失败，保留原回复', errFields(err));
    }
  }

  /*
   * 情绪标签：从回复末尾抠出来，结算进状态机，正文里去掉。
   * 标签不给她看、也不存进聊天记录（存进去的话，下一轮他会被自己写过的标签带着走）。
   */
  reply = (await applyAffectFromReply(reply)).text;

  /* 他若在回复里写了 [关掉闹钟]，就真关掉，并把这个标记从正文里去掉 */
  reply = (await applyAlarmFromReply(reply)).text;

  /* 聊天里他也能定下次醒来的时间：[下次醒来 90分钟｜理由：…] */
  reply = await applyNextWakeFromReply(reply);

  return finalizeTurn(turn, reply, { llmMs: Date.now() - tLlm });
}

/** 聊天里定闹钟：抠出 [下次醒来 …] 写进设置，返回去掉标记后的正文 */
async function applyNextWakeFromReply(raw: string): Promise<string> {
  try {
    const { applyNextWake } = await import('../wake/turn.js');
    return await applyNextWake(raw);
  } catch (err) {
    log.warn('聊天里定闹钟失败（不影响回复）', errFields(err));
    return raw;
  }
}

/**
 * 处理聊天里的 [关掉闹钟]。
 * 她用说话的方式把闹钟"打断"时，让他自己决定这个闹钟还留不留。
 */
async function applyAlarmFromReply(raw: string): Promise<{ text: string; cancelled: boolean }> {
  try {
    const { stripAlarmCancel, clearAlarm } = await import('../wake/alarm.js');
    const r = stripAlarmCancel(raw);
    if (r.cancelled) {
      await clearAlarm();
      log.info('他把她说话时出现的闹钟关掉了');
    }
    return r;
  } catch {
    return { text: raw, cancelled: false };
  }
}

/**
 * 把回复末尾的情绪标签结算掉。
 *
 * 只做两件事：抠标签、按标签（或没有标签）推进一行状态。
 * 失败一律不影响对话 —— 情绪错了是小事，话没发出去是大事。
 */
async function applyAffectFromReply(
  raw: string,
  opts: { interaction?: boolean } = {},
): Promise<{ text: string; event: unknown }> {
  try {
    const { parseAffect, stripAffect, transitionAffect } = await import('../affect/engine.js');
    const { loadAffect, saveAffect } = await import('../affect/store.js');
    const event = parseAffect(raw);
    const text = stripAffect(raw);
    const state = await loadAffect();
    const next = transitionAffect(state, event, Date.now(), opts);
    await saveAffect(next);
    if (event) log.info('他的心境变了', { event, mood: next.mood, intensity: Math.round(next.moodIntensity) });
    return { text, event };
  } catch (err) {
    log.warn('情绪结算失败（不影响回复）', errFields(err));
    return { text: raw, event: null };
  }
}

/**
 * 流式出口：先把 meta（会话 id）推给前端，然后逐字推 delta，最后推 done。
 * 事件格式：`event: meta|delta|done|error` + `data: JSON`
 */
export async function handleChatStream(req: ChatRequest, res: Response): Promise<void> {
  const turn = await prepareTurn(req);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // nginx 需要它来关掉缓冲，否则流式会被攒成一坨
    'x-accel-buffering': 'no',
  });

  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('meta', {
    sessionId: turn.sessionId,
    recallMs: turn.recallMs,
    recalled: turn.recall.recalled.map((r) => ({ id: r.id, kind: r.kind, routes: r.routes })),
    timelineLines: turn.timelineLines,
    driveHints: turn.driveHints,
  });

  const tLlm = Date.now();
  let firstTokenMs: number | undefined;
  let full = '';
  let reasoning = '';

  /*
   * 流式过滤器：把可能正在输入的 ⟦AD:...⟧ 尾巴扣住，
   * 别让她在屏幕上看到半个情绪标签。
   */
  const { AffectStreamFilter } = await import('../affect/engine.js');
  const filter = new AffectStreamFilter();

  try {
    full = await chatTextStream(
      turn.messages,
      {
        endpoint: 'chat',
        temperature: getSetting('chat.temperature', 0.9),
        maxTokens: getSetting('llm.chat_max_tokens', 4000),
        label: 'reply-stream',
      },
      (delta) => {
        if (firstTokenMs === undefined) firstTokenMs = Date.now() - tLlm;
        const visible = filter.push(delta);
        if (visible) send('delta', { t: visible });
      },
      // 思考链：原始推理逐字推给前端（默认折叠，她自己决定要不要看）
      (t) => {
        reasoning += t;
        send('reasoning', { t });
      },
    );
  } catch (err) {
    log.error('流式对话失败', errFields(err));
    send('error', { message: String((err as Error)?.message ?? err).slice(0, 300) });
    res.end();
    return;
  }

  const llmMs = Date.now() - tLlm;

  /* 标签收尾：剩下的正文补发出去，标签丢掉，状态结算 */
  try {
    const tail = filter.flush();
    if (tail.text) {
      const { stripAlarmCancel, clearAlarm } = await import('../wake/alarm.js');
      const cleaned = stripAlarmCancel(tail.text);
      if (cleaned.cancelled) await clearAlarm().catch(() => undefined);
      // [下次醒来 …] 这条标记也别发到屏幕上，交给下面的 applyNextWakeFromReply 处理
      const { NEXT_WAKE_RE } = await import('../wake/turn.js');
      const shown = cleaned.text.replace(NEXT_WAKE_RE, '').trim();
      if (shown) send('delta', { t: shown });
    }
  } catch {
    /* 过滤器没东西就算了 */
  }
  full = (await applyAffectFromReply(full)).text;
  full = (await applyAlarmFromReply(full)).text;
  full = await applyNextWakeFromReply(full);

  // 流式已经吐出去了，收不回来；但必须让前端和她知道"这条里有记不清的成分"。
  const check = detectFabrication(full, turn.contextText);
  if (check.suspicious.length > 0) {
    log.warn('流式回复里有疑似编造的细节（已提示前端）', { suspicious: check.suspicious });
    send('warning', {
      message: '这条回复里有记不清却被说具体的成分',
      suspicious: check.suspicious,
    });
  }

  const result = await finalizeTurn(turn, full, { llmMs, firstTokenMs }, reasoning);
  send('done', { ...result, firstTokenMs, suspicious: check.suspicious });
  res.end();
}

/** 聊天历史（刷新后要把记录读回来） */
export async function getChatHistory(
  sessionId: string,
  limit = 60,
): Promise<{
  sessionId: string;
  messages: { seq: number; role: string; content: string; at: string; meta: Record<string, unknown> }[];
}> {
  const { many } = await import('../db/pool.js');
  const rows = await many<{
    seq: string;
    role: string;
    content: string;
    event_time: string;
    meta: Record<string, unknown> | null;
  }>(
    `select seq, role, content, event_time, meta
       from messages
      where session_id = $1
      order by seq desc
      limit $2`,
    [sessionId, limit],
  );
  return {
    sessionId,
    messages: rows
      .reverse()
      .map((r) => ({
        seq: Number(r.seq),
        role: r.role,
        content: r.content,
        at: r.event_time,
        meta: r.meta ?? {},
      })),
  };
}
