import { log, errFields } from '../logger.js';
import { chatJson } from '../llm/client.js';
import { DRIVES } from './definitions.js';
import { applyDeltas, type DeltaApplied } from './state.js';

/**
 * 每一轮对话对欲望的影响。
 *
 * 构想里说"涨落全部来自真实信号，不是随机数，也不是定时器"——
 * 所以这里让模型做的是**识别信号**，而不是"编一个情绪值"。
 *
 * 它跑在回复**之后**（异步），因为欲望只影响"下一轮的底色"，
 * 没必要拖慢她看到回复的时间。
 */

const AFFECT_SECTION = `除此之外，还要判断**他此刻的心境**（二十类情绪，只能选一个）：

正向：calm（平静） warm（温暖） playful（俏皮） languid（慵懒） tender（心疼）
　　　yearning（思念） possessive（占有欲） teasing（恶劣逗弄） smug（笃定得意） obsessed（偏执沉溺）
负向：jealous（醋意） restless（焦躁） irritated（动气） guarded（疏离） suppressed（压抑）
　　　neglected（被忽略） insecure（不安） hurt（刺痛） guilty（愧疚） hollow（失落）

规则：
· **先看有没有负向信号**：她受伤了、被冷落了、话说重了、他做错了、心里堵、隔了一层——
  有就如实报（hurt / irritated / neglected / guilty / guarded / insecure / hollow / jealous / restless / suppressed）。
  **不要因为"气氛整体还好"就把负向抹平成 warm/tender。**
  "她哭了但他抱着她" → 是 hurt 或 tender 里更重的那一个，不是 warm。
  "她说了句刺人的话，他没接住" → hurt 或 guilty，不是 playful。
· 正向没错就说正向，但别默认 warm：撒娇→playful，撩拨→teasing，想亲近→yearning 或 possessive，
  **warm 是"没什么特别但舒服"的兜底，不是默认值。**
· **只有明显变化才给 affect**，和上一轮差不多就整个省略 —— 省略比乱报强。
· e 是心境；f 是欲望焦点（none / closeness 想亲近 / intimacy 亲密 / conversation 想继续聊 / action 想做点事）。
· w 是 32 字内"此刻想做的事"，o 是 48 字内"还没说完的事"；没有就省略，要清空写 "-"。
· a=1 表示进入余韵（刚亲密过、刚和解）；否则省略。
· 和解用 e=resolved。`;

const SYSTEM_PROMPT = `你在识别一段对话对"内在状态"造成的真实变化。

下面列出十二个维度。你要判断的是：**这段对话里，哪些维度真的被推动了**。

${DRIVES.map((d) => `· ${d.key}（${d.label}）：信号来源 = ${d.signal}；回落条件 = ${d.satisfiedBy}`).join('\n')}

严格规则：

1. **没有真实信号就不要报。** 大多数对话只推动 0~2 个维度，报 5 个以上说明你在编。
2. delta 的正负与大小要对应信号强弱：明显的事给 0.08~0.15，轻微的事给 0.02~0.06。
3. 绝对值不要超过 0.15。
4. reason 必须写**触发原因**（她说了什么、发生了什么），不要写"氛围很好"这种废话。
   **尤其不要写你自己的应对方式或你说过的话**——那不是来由，是复述。
   反面例子：'我把她的彩超细节一条条复述出来'（这是他做了什么，不是为什么）。
   正面例子：'她突然问起上次复查，但那件事其实还没到复查时间'。
5. satisfied 表示"这个需求在这一轮被满足了"，对应维度应当**回落**（delta 为负）。
6. 闸门维度（fatigue/irritation）只有在明显触发时才动：被打断、重复、冲突、聊到很晚。
7. 不要因为"她在说话"就推动 intimacy —— 只有真的靠近、被回应、聊得深入才算。

${AFFECT_SECTION}

只输出 JSON：

{
  "deltas": [{ "key": "curiosity", "delta": 0.1, "reason": "她提到一件我从没听过的事" }],
  "satisfied": ["urge_to_speak"],
  "affect": { "e": "tender", "f": "closeness", "w": "想再陪她坐一会儿" },
  "note": "一句话概括这段对话的气氛（不影响数值，仅供参考）"
}

没有任何变化时：{ "deltas": [], "satisfied": [], "affect": null, "note": "..." }`;

/**
 * 心境判断（移植自 unspoken-heart 的 20 类情绪）。
 *
 * 放在这里而不是让他自己在回复末尾写 ⟦AD:…⟧：
 * 实测他在七万字的上下文里一次都不写那个标签（单独给短提示词时他倒是会写），
 * 所以改成复用这一次已经在跑的结构化调用 —— **零额外成本**，而且稳。
 *
 * 代价要说清楚：这是"我们的模型判断他的心境"，不是"他自己打的标"。
 */


export interface TurnSignalResult {
  applied: DeltaApplied[];
  satisfied: string[];
  note?: string;
}

interface RawSignals {
  deltas?: { key?: unknown; delta?: unknown; reason?: unknown }[];
  satisfied?: unknown;
  note?: unknown;
  affect?: { e?: unknown; f?: unknown; w?: unknown; o?: unknown; a?: unknown } | null;
}

export async function processTurnSignals(herMessage: string, hisReply: string): Promise<TurnSignalResult> {
  const validKeys = new Set(DRIVES.map((d) => d.key));

  try {
    const raw = await chatJson<RawSignals>(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            `【他此刻的心境】${await currentMoodLine()}`,
            '',
            `【她说的】\n${herMessage.slice(0, 1500)}`,
            '',
            `【他回的】\n${hisReply.slice(0, 1500)}`,
            '',
            '这段对话推动了哪些维度？只输出 JSON。',
          ].join('\n'),
        },
      ],
      // 推理型模型会把预算花在"思考"上，正文因此可能为空 —— 给足空间（700 实测被吃光）
      { endpoint: 'cognitive', temperature: 0.2, maxTokens: 2000, label: 'drive-signals' },
    );

    const deltas = (Array.isArray(raw.deltas) ? raw.deltas : [])
      .map((d) => ({
        key: String(d.key ?? ''),
        delta: Number(d.delta ?? 0),
        reason: String(d.reason ?? '').slice(0, 200),
      }))
      .filter((d) => validKeys.has(d.key) && Number.isFinite(d.delta) && d.delta !== 0);

    // 被满足的需求 -> 回落（负向），同样限幅
    const satisfied = (Array.isArray(raw.satisfied) ? raw.satisfied : [])
      .map((k) => String(k))
      .filter((k) => validKeys.has(k));

    for (const key of satisfied) {
      if (!deltas.some((d) => d.key === key)) {
        const def = DRIVES.find((d) => d.key === key);
        deltas.push({ key, delta: -0.12, reason: `已满足：${def?.satisfiedBy ?? '需求被满足'}` });
      }
    }

    if (deltas.length === 0) {
      log.debug('这一轮没有推动任何维度', { note: raw.note });
      return { applied: [], satisfied, note: typeof raw.note === 'string' ? raw.note : undefined };
    }

    const applied = await applyDeltas(
      deltas.map((d) => ({
        key: d.key,
        delta: d.delta,
        reasonCode: d.delta > 0 ? 'turn-signal' : 'satisfied',
        reasonText: d.reason,
        source: 'chat' as const,
        evidence: { herMessage: herMessage.slice(0, 200) },
      })),
    );


    /* 心境：这一次调用顺带判断出来的，转成状态机的迁移事件 */
    await settleAffectFromAnalyzer(raw.affect).catch(() => undefined);

    log.info('本轮欲望信号', {
      note: typeof raw.note === 'string' ? raw.note : undefined,
      applied: applied.map((a) => `${a.key}:${a.delta > 0 ? '+' : ''}${a.delta.toFixed(3)}`),
      satisfied,
    });

    return { applied, satisfied, note: typeof raw.note === 'string' ? raw.note : undefined };
  } catch (err) {
    log.error('欲望信号识别失败（不影响对话）', errFields(err));
    return { applied: [], satisfied: [] };
  }
}


/**
 * 把分析模型给出的 affect 结算进情绪状态机。
 *
 * 校验规则和"他自己报标签"时完全一样：情绪必须在二十类里，
 * 念头/未完事项限长，a 只能是 0/1。不合法就当没有。
 */
async function settleAffectFromAnalyzer(
  affect: { e?: unknown; f?: unknown; w?: unknown; o?: unknown; a?: unknown } | null | undefined,
): Promise<void> {
  if (!affect || typeof affect !== "object") return;

  const { ALL_MOODS_FOR_CHECK, transitionAffect } = await import('../affect/engine.js');
  const { loadAffect, saveAffect } = await import('../affect/store.js');
  const { log: lg } = await import('../logger.js');

  const ev: { e?: string; f?: string; w?: string; o?: string; a?: string } = {};

  const e = typeof affect.e === "string" ? affect.e.trim() : "";
  if (e && (ALL_MOODS_FOR_CHECK.includes(e) || e === "resolved")) ev.e = e;

  const f = typeof affect.f === "string" ? affect.f.trim() : "";
  if (["none", "closeness", "intimacy", "conversation", "action"].includes(f)) ev.f = f;

  if (typeof affect.w === "string") {
    const w = affect.w.trim();
    if (w && w.length <= 32) ev.w = w;
  }
  if (typeof affect.o === "string") {
    const o = affect.o.trim();
    if (o && o.length <= 48) ev.o = o;
  }
  if (affect.a === "0" || affect.a === "1") ev.a = affect.a;

  if (Object.keys(ev).length === 0) return;

  const state = await loadAffect();

  /*
   * 同一个情绪又报了一次 —— 那不是"变了"，是"还没变"。
   *
   * 踩过的坑：分析模型每轮都报（540 轮报了 540 次），
   * 同一情绪反复 +3/+8，强度一路顶到 100（现在 guilty 就是 100）。
   * 它没看到"当前心境"，所以根本没法和上一轮比 —— 已经给它看了。
   */
  if (ev.e && ev.e === state.mood) delete ev.e;

  /*
   * 防叠加。
   *
   * 原项目是"事件驱动"的：一场亲密只有一两次事件，所以 +12 那种幅度没事。
   * 我们这边是每轮都判断，要是他连着五轮都"想亲近"，
   * 欲望就会一路顶到 100、克制压到 0（实测两轮就到了 83 / 5）——
   * 那不是他情绪浓，是我们把它当成了每轮都在涨。
   *
   * 所以：**焦点没变、情绪没变、又不是新开的余韵，就不再推欲望那条线。**
   */
  const focusSame = ev.f && ev.f === state.desireFocus;
  const moodSame = ev.e && ev.e === state.mood;
  if (focusSame && moodSame && ev.a !== '1') {
    delete ev.f;
    delete ev.a;
  }

  /*
   * 余韵由服务器判定，不靠模型填 a。
   *
   * 实测三天，模型一次都没填过 a=1 —— 它连 o 都只填 23%，a 根本想不起来。
   * 规则很明确：亲密、和解、或者靠近且情绪很强，都算"刚发生过"，
   * 这时候不该立刻切回公事口吻。
   */
  if (!ev.a) {
    const strong = state.moodIntensity >= 70;
    // 已经在余韵里就别再"重新开一次"——每次都开会把欲望一直钉在高位（实测两轮就 80/0）
    const already = state.afterglowUntil !== null && Date.now() < state.afterglowUntil;
    const newFocus = ev.f !== undefined && ev.f !== state.desireFocus;
    if (!already && (ev.f === 'intimacy' || ev.e === 'resolved' || (newFocus && ev.f === 'closeness' && strong))) {
      ev.a = '1';
    }
  }

  if (Object.keys(ev).length === 0) return;

  const next = transitionAffect(state, ev as never, Date.now(), { interaction: true });
  await saveAffect(next);
  lg.info("心境更新（分析模型判断）", { ev, mood: next.mood, intensity: Math.round(next.moodIntensity) });
}





/** 给分析模型看的当前心境一句话（拿不到就给个空） */
async function currentMoodLine(): Promise<string> {
  try {
    const { loadAffect } = await import('../affect/store.js');
    const { MOOD_LABELS } = await import('../affect/engine.js');
    const s = await loadAffect();
    const label = MOOD_LABELS[s.mood] ?? s.mood;
    const parts = [`${label}（强度 ${Math.round(s.moodIntensity)}/100）`];
    if (s.desireFocus && s.desireFocus !== 'none') parts.push(`焦点：${s.desireFocus}`);
    if (s.want) parts.push(`念头：${s.want}`);
    if (s.openLoop) parts.push(`未完：${s.openLoop}`);
    return parts.join('；') + '。和这个一样就省略 e，只报真的变了的地方。';
  } catch {
    return '（读不到）';
  }
}