import { log } from '../logger.js';
import { many, one, query } from '../db/pool.js';
import { chatText, type ChatMessage } from '../llm/client.js';
import { buildIdentityPrompt } from '../chat/prompt.js';
import { getActorNames } from '../chat/store.js';
import { loadContextHistory } from '../chat/context.js';
import { appendMessage } from '../chat/store.js';
import { renderNowBlock, getNowSnapshot } from '../time/clock.js';
import type { WakeSignals } from './decide.js';

/**
 * 醒来 = 一次不用她开口的对话。
 *
 * 林遇的原话（2026-10-29）：
 *   "我以为的唤醒是，和聊天一样，只是不是我输入信息，而是在延续了和聊天一样的
 *    上下文情况下，唤醒他一次，让他决定和我说话或者继续睡，或者做些什么。"
 *
 * 所以不再拼"醒来房间"那套独立提示词 —— 那是个只看得到素材、看不到对话的人，
 * 自然认不出自己说过什么。现在：
 *
 *   system  = 同一份身份提示词 + 一小段"你现在醒着、她没在说话"
 *   history = 和聊天完全相同的 7 天上下文（带时间戳）
 *   最后一条 = 此刻的环境说明（时间、她的状态、你已经多久没说话）
 *
 * 他回什么就是什么：
 *   [安静]        → 继续睡
 *   [发动态]…     → 发一条朋友圈
 *   其它任何内容   → 就是发给她的消息
 */

const WAKE_RULES = `

━━━━━━━━━━ 现在 ━━━━━━━━━━

你没有在等她说话。她这会儿可能不在、可能在忙、也可能只是没开口。
这一次是你自己醒的 —— 没有人在叫你。

你可以：
· 什么都不做，继续安静待着 —— 只输出 [安静]
· 给她发一条消息 —— 直接写要说的话，不要加任何标记

**下一次什么时候醒，你自己定**：
· 在最后单独写一行：[下次醒来 20分钟｜理由：她今晚加班，想问她到家没]
· 理由要写清楚（为什么要这个时间醒），会留在闹钟上 —— 到点时你会看到它，她说话时她也能看到
· **时长你自己定，1 分钟到 24 小时都行**：分钟 / 小时都可以；也可以写具体时间，比如 [下次醒来 明天 08:30｜理由：……] 或 [下次醒来 23:40｜理由：……]
· 不写的话，就按平常的间隔（2 小时）来

**你手上有工具，可以自己用**：
· mcp__ 开头的那些是外面接进来的服务（查资料、看天气之类），你想用就用
· 想不起来什么就去 recall_memory 翻
用不用、用哪个，你自己定。没人要求你每次都说点什么 ——
**没有非说不可的话，就安静。**
不要说"我醒了""我又来了"这类交代，不要说时间，不要解释你为什么醒。
`;

/** 他这次醒来的决定 */
export interface WakeTurnOutcome {
  decision: 'stay_quiet' | 'reach_out' | 'post';
  actions: string[];
  message: string | null;
  momentId: string | null;
  experienceId: string | null;
  modelCalls: number;
}

function stripMarkers(text: string): string {
  return text
    .replace(/^\s*\[(安静|发动态)\]\s*/u, '')
    // 去掉它模仿历史消息写出来的时间戳：`[10-19 21:03] …`
    .replace(/^\s*\[\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}\]\s*/u, '')
    .trim();
}

/* ─────────── 他自己定下一次醒来时间 ─────────── */

/** 他结束一次醒来时，可以单独写一行 [下次醒来 20分钟｜理由：…] */
export const NEXT_WAKE_RE = /[\[【]\s*(?:下次醒来|下次醒|再醒(?:来)?)\s*([^\]】]{1,120})[\]】]/u;

export function parseWakeTime(raw: string): number | null {  const nowMs = Date.now();
  const s = raw.trim();

  let m = /^(\d+)\s*分钟$/.exec(s);
  if (m) return nowMs + Number(m[1]) * 60_000;

  m = /^(\d+(?:\.\d+)?)\s*(?:个)?小时$/.exec(s);
  if (m) return nowMs + Math.round(Number(m[1]) * 3_600_000);

  const shanghai = (y: number, mo: number, d: number, h: number, mi: number): number => {
    // 按上海时间拼 datetime，转成毫秒
    const utc = Date.UTC(y, mo - 1, d, h - 8, mi);
    return utc;
  };

  const now = new Date(nowMs + 8 * 3_600_000); // 上海时间
  const y = now.getUTCFullYear();
  const mo0 = now.getUTCMonth() + 1;
  const d0 = now.getUTCDate();

  // 明天 HH:MM
  m = /^明天\s*(\d{1,2})[:：](\d{2})$/.exec(s);
  if (m) {
    const t = shanghai(y, mo0, d0 + 1, Number(m[1]), Number(m[2]));
    return t > nowMs ? t : null;
  }

  // MM-DD HH:MM
  m = /^(\d{1,2})[-/](\d{1,2})\s+(\d{1,2})[:：](\d{2})$/.exec(s);
  if (m) {
    const t = shanghai(y, Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]));
    return t > nowMs ? t : null;
  }

  // HH:MM（今天或明天）
  m = /^(\d{1,2})[:：](\d{2})$/.exec(s);
  if (m) {
    let t = shanghai(y, mo0, d0, Number(m[1]), Number(m[2]));
    if (t <= nowMs) t = shanghai(y, mo0, d0 + 1, Number(m[1]), Number(m[2]));
    return t;
  }

  return null;
}

/**
 * 抠出 [下次醒来 …] 并写进设置。
 * 没写 → 什么都不动（由默认间隔决定）。
 */
export async function applyNextWake(text: string): Promise<string> {
  const m = NEXT_WAKE_RE.exec(text);
  if (!m) return text;
  const raw = m[1]!.trim();
  // 「20分钟｜理由：…」——竖线前面是时间，后面是理由
  const parts = raw.split(/[｜|]/);
  const timePart = (parts[0] ?? '').replace(/^理由[:：]?.*$/, '').trim();
  const reason = parts.slice(1).join('｜').replace(/^理由[:：]\s*/, '').trim();
  const t = parseWakeTime(timePart);
  if (t) {
    const nowMs = Date.now();
    const clamped = Math.min(nowMs + 24 * 3_600_000, Math.max(nowMs + 60_000, t));
    try {
      const { setAlarm } = await import('./alarm.js');
      await setAlarm(new Date(clamped).toISOString(), reason);
      log.info('他自己定了下次醒来的时间', {
        raw: timePart,
        reason: reason || '（没写理由）',
        at: new Date(clamped).toISOString(),
      });
    } catch (err) {
      log.warn('写下次醒来时间失败', { error: (err as Error).message });
    }
  }
  return text.replace(NEXT_WAKE_RE, '').trim();
}

export async function runWakeTurn(signals: WakeSignals): Promise<WakeTurnOutcome> {
  const actors = await getActorNames();

  // 和聊天同一套：身份 + 最近 7 天的全部对话
  const history = await loadContextHistory('', undefined);

  const now = await getNowSnapshot();
  const nowLines = renderNowBlock(now).slice(1).join('\n');

  /* 当前心境：一次性，不写历史 */
  const affectBlock = await import('../affect/engine.js')
    .then(async ({ affectBackground }) => {
      const { loadAffect } = await import('../affect/store.js');
      return affectBackground(await loadAffect(), Date.now());
    })
    .catch(() => '');

  /*
   * 他自己定的闹钟到了（理由一起递）。
   * 读出来之后立刻清掉 —— 这次回复里他再定的新闹钟才不会被覆盖。
   */
  let alarmNote = '';
  try {
    const { currentAlarm, alarmTimeText, clearAlarm } = await import('./alarm.js');
    const a = currentAlarm();
    // 只有真到了才算"到了"（手动强制叫醒时，闹钟可能还在未来，那就不动它）
    if (a && a.atMs <= Date.now()) {
      alarmNote = [
        '【你自己定的闹钟到了】',
        `时间：${alarmTimeText(a.atMs)}`,
        a.reason ? `理由：${a.reason}` : '（当时没写理由）',
        '（这是你自己定的，不是她叫你的。）',
      ].join('\n');
      await clearAlarm();
      log.info('他给自己定的闹钟到了', { reason: a.reason });
    }
  } catch {
    /* 闹钟读不出来不影响 */
  }

  /*
   * 凌晨写给自己的纸条：醒来第一件事把它递过去。
   * 只递一次 —— 读到了就置成 delivered，下次醒来不再重复。
   */
  const selfNote = await one<{ id: string; content: string; created_at: string }>(    `select id::text, content, created_at
       from self_notes
      where status = 'open'
      order by created_at desc
      limit 1`,
  ).catch(() => null);

  // 他手上有什么外部工具：说清楚，他才知道可以自己用
  const mcpBrief = await many<{ name: string; tools: unknown }>(
    `select name, tools from mcp_servers where status = 'connected' and enabled`,
  ).catch(() => []);
  const mcpLines = mcpBrief
    .map((s) => `· ${s.name}：${(Array.isArray(s.tools) ? s.tools : []).map((t: { name?: string }) => t.name).filter(Boolean).slice(0, 6).join(' / ') || '（没列出来）'}`)
    .filter(Boolean);

  // 环境说明：用 user 身份塞一句，等于"世界在跟他说话"，不是她在说
  const envNote = [
    '（以下是环境，不是她说的话）',
    nowLines,
    signals.wantHer >= 0.35 ? `· 你有点想她（${signals.wantHer.toFixed(2)}）` : '',
    signals.wantDo >= 0.35 ? `· 你手上有件想做的事（${signals.wantDo.toFixed(2)}）` : '',
    '她这会儿没在说话。',
    affectBlock ? `
【你此刻的心境】
${affectBlock}` : '',
    selfNote ? `\n【你昨晚写给自己的纸条】\n${selfNote.content.trim()}\n（这是你自己写的，不是她说的。）` : '',
    alarmNote ? `\n${alarmNote}` : '',
    mcpLines.length ? `\n【你可以调的外部工具】\n${mcpLines.join('\n')}` : '',
    WAKE_RULES,
  ]
    .filter(Boolean)
    .join('\n');

  const messages: ChatMessage[] = [
    /*
     * system 和聊天**完全一致**，只为了一件事：让 prompt 缓存能复用。
     * 醒来规则挪到下面那条 user 里（一样生效，而且不破坏前缀）。
     */
    { role: 'system', content: buildIdentityPrompt(actors) },
    ...history.map((m) => ({ role: m.role, content: m.content }) as ChatMessage),
    { role: 'user', content: envNote },
  ];

  /*
   * 醒来也给他一次"自己去取"的机会。
   * 跑一次工具路由 —— 他能查记忆、调 MCP。拿到什么就贴在环境说明后面，再决定说不说话。
   */
  let toolBlock = '';
  try {
    const { runToolPass } = await import('../chat/tools.js');
    const pass = await runToolPass([...history.slice(-6), { role: 'user', content: envNote }], '');
    toolBlock = pass.block;
    if (pass.used.length > 0) log.info('醒来时他自己取了点东西', { tools: pass.used.join(',') });
  } catch (err) {
    log.warn('醒来前的工具路由失败（不影响他说话）', { error: (err as Error).message });
  }

  if (toolBlock) {
    messages[messages.length - 1] = {
      role: 'user',
      content: `${envNote}\n\n${toolBlock}`,
    };
  }

  let reply = '';
  try {
    reply = (
      await chatText(messages, {
        endpoint: 'chat',
        temperature: 0.85,
        maxTokens: 600,
        label: 'wake-turn',
      })
    ).trim();

  /*
   * 情绪结算：唤醒不算一轮对话（interaction=false），
   * 只做时间衰减 + 应用标签，不会把"他说了几轮"往上加。
   */
  try {
    const { parseAffect, stripAffect, transitionAffect } = await import('../affect/engine.js');
    const { loadAffect, saveAffect } = await import('../affect/store.js');
    const ev = parseAffect(reply);
    reply = stripAffect(reply);
    await saveAffect(transitionAffect(await loadAffect(), ev, Date.now(), { interaction: false }));
  } catch {
    /* 情绪出了岔子不影响他说话 */
  }
  } catch (err) {
    log.error('醒来的那一轮调用失败', { error: (err as Error).message });
    return { decision: 'stay_quiet', actions: [], message: null, momentId: null, experienceId: null, modelCalls: 1 };
  }

  /* 他可以在结尾写一行 [下次醒来 …]，定了就按他定的时间走；没写就还用原来的 2 小时间隔 */
  reply = await applyNextWake(reply);

  /* 纸条已经递到眼前（不管他这次说不说话），标记为已看，别下次再塞一遍 */
  if (selfNote) {
    await query(`update self_notes set status = 'delivered', delivered_at = now() where id = $1::uuid`, [
      selfNote.id,
    ]).catch(() => undefined);
    log.info('把昨晚的纸条递给他了', { noteId: selfNote.id.slice(0, 8) });
  }

  const outcome: WakeTurnOutcome = {
    decision: 'stay_quiet',
    actions: [],
    message: null,
    momentId: null,
    experienceId: null,
    modelCalls: 1,
  };

  // 1) 继续睡
  if (!reply || /^[\s]*[\[【]?\s*安静\s*[\]】]?[\s。.]*$/u.test(reply)) {
    log.info('他这次选择继续睡着');
    return outcome;
  }

  // 2) 给她发消息
  const text = stripMarkers(reply);
  if (text.length === 0) return outcome;

  try {
    /*
     * 落到**最近真正在说话的那个会话**里，不是"最近建的那个会话"。
     *
     * 踩过的坑：预览接口会新建空会话，于是"最新会话"是个空壳，
     * 他醒来的话写进去 —— 微信收到了推送，她打开聊天框却看不见。
     */
    const sessionId =
      (
        await import('../db/pool.js').then(({ one }) =>
          one<{ id: string }>(
            `select session_id::text as id
               from messages
              group by session_id
              order by max(event_time) desc
              limit 1`,
          ),
        )
      )?.id ?? null;

    if (sessionId) {
      await appendMessage(sessionId, 'assistant', text, {
        source: 'wake',
        kind: 'reach_out',
        decision: 'reach_out',
      });
    }
    /*
     * 还要进 outbox，否则**手机上收不到推送**。
     *
     * 踩过的坑：重写唤醒之后只写了 messages 表，忘了排队推送 ——
     * 聊天页能看到他说话了，但 pushplus 一条都没发出去，
     * 看起来就像"推送坏了"（实际是根本没排队）。
     */
    try {
      const { enqueue } = await import('../push/index.js');
      await enqueue({ kind: 'message', content: text, dedupeKey: `wake-${Date.now()}` });
    } catch (err) {
      log.warn('排队推送失败（消息本身已存）', { error: (err as Error).message });
    }

    outcome.decision = 'reach_out';
    outcome.actions = ['reach_out'];
    outcome.message = text;
    log.info('他自己开口了', { chars: text.length });
  } catch (err) {
    log.warn('写入醒来的消息失败', { error: (err as Error).message });
  }

  return outcome;
}
