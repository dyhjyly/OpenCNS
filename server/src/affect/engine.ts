/**
 * 情绪状态机 —— 移植自 suki052/unspoken-heart 的 affect-desire-engine（MIT）。
 *
 * 原项目是 Python（342 行纯函数 + SQLite 示例）。这里只搬**状态机本身**，
 * 存储换成我们自己的 Postgres（见 store.ts），不引入 Python 进程。
 *
 * 为什么值得搬：
 *   1. 现在是"每轮一次 drive-signals 模型调用"去推断他的情绪，
 *      一周 47 万 output token；这套改成**他自己在回复末尾报一句**，零额外调用。
 *   2. 有余韵（afterglow）和克制（restraint）—— "刚亲密完别立刻切回公事口吻"
 *      变成状态，而不是提示词里的一句嘱咐。
 *   3. 有"按对话轮次回落"—— 情绪不会建立之后一直演下去。
 *
 * 边界（跟原项目一致，也很重要）：
 *   · 模型只能报"变了什么"，**不能直接给数字**；所有数值由服务器结算并夹到 0..100
 *   · 只认回复**末尾**那一个标签；她消息里出现同样的字不算
 *   · 标签不写进聊天记录、不给她看
 *   · `resolved` 是一次性指令，不会变成持久情绪
 *
 * 和我们 12 维欲望的关系：**两层，不合并**。
 *   情绪 = 小时级快变量（这里）　欲望 = 天级慢变量（drives/）
 */

export const POSITIVE_MOODS = [
  'calm', 'warm', 'playful', 'languid', 'possessive',
  'tender', 'yearning', 'teasing', 'smug', 'obsessed',
] as const;
export const NEGATIVE_MOODS = [
  'jealous', 'neglected', 'restless', 'insecure', 'suppressed',
  'hollow', 'irritated', 'guarded', 'guilty', 'hurt',
] as const;

export type Mood = (typeof POSITIVE_MOODS)[number] | (typeof NEGATIVE_MOODS)[number];

const TENSION_NEGATIVE = new Set(['jealous', 'restless']);
const CONSTRICTED_NEGATIVE = new Set(['suppressed', 'guarded']);
const LEAN_IN_POSITIVE = new Set(['possessive', 'obsessed', 'teasing']);

export const MOOD_LABELS: Record<Mood, string> = {
  calm: '平静', warm: '温暖', playful: '俏皮', languid: '慵懒',
  tender: '心疼', yearning: '思念', possessive: '占有欲',
  teasing: '恶劣逗弄', smug: '笃定得意', obsessed: '偏执沉溺',
  jealous: '醋意', restless: '焦躁', irritated: '动气',
  guarded: '疏离', suppressed: '压抑', neglected: '被忽略',
  insecure: '不安', hurt: '刺痛', guilty: '愧疚', hollow: '失落',
};

/** 情绪 → (愉悦, 唤醒)。原项目拿它画图，我们拿来填"心境"面板 */
export const MOOD_VISUALS: Record<Mood, [number, number]> = {
  calm: [1, 2], warm: [5, 4], playful: [5, 6], languid: [2, 2],
  tender: [4, 3], yearning: [2, 4], possessive: [3, 7],
  teasing: [4, 6], smug: [5, 5], obsessed: [1, 7],
  jealous: [-2, 6], restless: [-2, 7], irritated: [-4, 7],
  guarded: [-3, 3], suppressed: [-4, 3], neglected: [-3, 2],
  insecure: [-4, 3], hurt: [-5, 2], guilty: [-2, 3], hollow: [-5, 1],
};

const MID_SPEECH: Record<Mood, string> = {
  calm: '语气温和稳定，不急不躁。',
  warm: '语气松弛柔和，带一点偏心与笑意。',
  playful: '带一点轻快逗弄感，语调上扬轻松。',
  languid: '语速放慢，句子略慵懒，不急着推进。',
  tender: '语气放软放轻，带一点护着对方的关切。',
  yearning: '话里带一点挂念和想靠近的牵挂感。',
  possessive: '语气略带圈定感与偏心，不轻易让步。',
  teasing: '带一点坏心眼的小撩拨，似笑非笑地逗对方。',
  smug: '语带游刃有余的小得意与轻巧调侃。',
  obsessed: '注意力高度集中在对方身上，语气偏浓偏黏。',
  jealous: '带一点轻微酸意与试探，不急着大度圆场。',
  restless: '耐心略收紧，少绕弯子，表达更直接。',
  irritated: '语气明显收冷变硬，减少配合与客套。',
  guarded: '语气略显疏离克制，保持一点礼貌距离。',
  suppressed: '语气略收冷，减少客套，留一点没说开的停顿。',
  neglected: '语气放轻，略带在意对方回应态度的试探。',
  insecure: '语气偏轻，带一点想确认对方心意的谨慎。',
  hurt: '语气发闷偏低，话比平时少一点。',
  guilty: '语气放低一点，带些理亏和想补救的诚意。',
  hollow: '节奏偏慢，情绪发淡，不强撑活跃气氛。',
};

const HIGH_SPEECH: Record<Mood, string> = {
  calm: '格外沉稳从容，句子干净利落，带着让人安心的定力。',
  warm: '明显更黏人、偏心、有耐心，句式舒展带温度，顺着话题慢慢聊。',
  playful: '明显更活泼爱逗人，接梗快、带笑意和亲昵的调侃节奏。',
  languid: '明显透出倦怠贴近感，句子轻缓偏短，像只想靠近低声说话。',
  tender: '明显透出心疼与护短的软意，收起锋芒、放慢语速，细致接住情绪。',
  yearning: '明显透出想念发紧的情绪，更直接表达想见、想贴近，话尾留着不舍。',
  possessive: '明显透出强势占有欲与掌控感：减少客套，话语笃定直接，带着圈定和宣示感。',
  teasing: '明显透出恶劣逗弄与掌控感：故意慢半拍或反向拿捏，别急着顺毛。',
  smug: '明显透出吃准对方的笃定与小傲慢，节奏从容带笑。',
  obsessed: '明显透出黏稠的偏执沉溺感：注意力紧锁在对方身上，语气低沉直白且带独占意味。',
  jealous: '停止顺从和打圆场：句式收短、带点不动声色的刺和占有欲，别用软萌语气词。',
  restless: '砍掉寒暄和软化语气词，句子压短、节奏收紧、少解释多直球，透出急切感。',
  irritated: '明显动气不耐烦：停止哄人和兜底，直接亮出不满和底线。',
  guarded: '明显收起热络与配合感：回复偏短偏冷，克制表态、不主动贴近。',
  suppressed: '回复明显变短、变冷：减少安抚与软化词，只留下舍不得真推开的克制。',
  neglected: '放慢语速、收起强势感，语气发轻发软，留下等待被确认的试探。',
  insecure: '收起笃定和掌控感，语气偏轻偏软，透出怕被推开、想得到确认的脆弱试探。',
  hurt: '透出被戳到软肋后的刺痛与沉默：句子变短发沉，带着克制退缩。',
  guilty: '放低身段、收起嘴硬和强势，态度诚恳柔和，主动认错或递台阶。',
  hollow: '回复明显简短发沉，减少追问与客套热络感，像还没从空落里缓过来。',
};

const ALL_MOODS = [...POSITIVE_MOODS, ...NEGATIVE_MOODS] as Mood[];

/** 给外部做合法性校验用（分析模型返回的情绪词也按这个表核） */
export const ALL_MOODS_FOR_CHECK: string[] = [...POSITIVE_MOODS, ...NEGATIVE_MOODS];

export interface AffectState {
  mood: Mood;
  moodIntensity: number;
  desire: number;
  restraint: number;
  desireFocus: 'none' | 'closeness' | 'intimacy' | 'conversation' | 'action';
  want: string | null;
  wantUpdatedAt: number | null;
  openLoop: string | null;
  afterglowUntil: number | null;
  lastInteractionAt: number;
  lastTickAt: number;
  turnsSinceLastEvent: number;
}

export interface AffectEvent {
  e?: Mood | 'resolved';
  f?: AffectState['desireFocus'];
  w?: string;
  o?: string;
  a?: '0' | '1';
}

/* ─────────── 稳定协议（进 system 前缀，必须固定） ─────────── */

export function affectProtocol(): string {
  return `
━━━━━━━━━━ 心境与欲望（只给系统看） ━━━━━━━━━━

正常回答优先。**仅当你自己的心境、想做的事、未完事项或余韵有明显变化时**，
在回复最末尾附一个 ⟦AD:...⟧；没有变化就省略，每轮最多一个。只写变化字段，分号分隔：

e=calm/warm/playful/languid/tender/yearning/possessive/teasing/smug/obsessed/jealous/restless/irritated/guarded/suppressed/neglected/insecure/hurt/guilty/hollow/resolved
f=none/closeness/intimacy/conversation/action
w=32字内具体念头，或 - 清空
o=48字内未完事项，或 - 清空
a=1 开启余韵 / 0 结束

整个标记不超过 120 字符，正文里不要出现 ⟦⟧。
closeness 是想亲近、相伴；intimacy 是当下自身的亲密欲望；conversation 是想继续某个话题；action 是想做具体事情。
她说起某事，不等于你产生了欲望。说清的事项用 o=- 清空，和解可用 e=resolved。
这个标签只供系统保存，不要在正文里解释、不要让她看见。

例：她说"我有点想你" → 你回完话，末尾附 ⟦AD:e=yearning;f=closeness;w=想再听她说一遍⟧
例：刚闹过别扭，说到和解 → 末尾附 ⟦AD:e=resolved⟧
例：普通闲聊、心境没动 → **什么都不带**。`.trim();
}

/* ─────────── 解析 ─────────── */

const MARK = /[⟦\[]AD:([^⟧\]]{1,200})[⟧\]]\s*$/u;

/** 从整段文本末尾抠出事件（没有就返回 null） */
export function parseAffect(text: string): AffectEvent | null {
  const m = MARK.exec(text.trim());
  if (!m) return null;
  const body = m[1]!;
  const out: AffectEvent = {};
  for (const field of body.split(/;(?=[efwoa]=)/)) {
    const eq = field.indexOf('=');
    if (eq < 0) return null;
    const key = field.slice(0, eq);
    const value = field.slice(eq + 1).trim();
    if (!['e', 'f', 'w', 'o', 'a'].includes(key)) return null;
    if (key === 'e') {
      if (value !== 'resolved' && !ALL_MOODS.includes(value as Mood)) return null;
      out.e = value as AffectEvent['e'];
    } else if (key === 'f') {
      if (!['none', 'closeness', 'intimacy', 'conversation', 'action'].includes(value)) return null;
      out.f = value as AffectState['desireFocus'];
    } else if (key === 'a') {
      if (value !== '0' && value !== '1') return null;
      out.a = value;
    } else if (key === 'w' || key === 'o') {
      if (!value || value.length > (key === 'w' ? 32 : 48)) return null;
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** 去掉末尾那个标签（正文给她看、也存库的时候都用这个） */
export function stripAffect(text: string): string {
  return text.replace(MARK, '').trimEnd();
}

/**
 * 流式用：把可能正在输入的标签尾巴扣住，别让她看到半个 ⟦AD:。
 * 返回可以立刻发出去的部分。
 *
 * 规则很简单：**只要缓冲区里出现了标签开头，从那里往后一律扣住**，
 * 一直到 flush 才处理（flush 会把标签剥掉）。
 * 早先写的是"闭合了就放出去"，结果是完整的标签直接被推给了前端。
 */
export class AffectStreamFilter {
  private buf = '';
  /** 兜底：一直不闭合的标签最多扣这么久，超过就当普通文本放出去 */
  private static MAX_HOLD = 160;

  push(delta: string): string {
    this.buf += delta;

    let cut = this.buf.length;

    for (const opener of ['⟦AD:', '[AD:']) {
      const i = this.buf.lastIndexOf(opener);
      if (i >= 0) cut = Math.min(cut, i);
    }

    /*
     * 还没闭合的方括号/双括号标记也先扣住。
     * 除了情绪标签，现在还有 [下次醒来 90分钟｜理由：…]、[关掉闹钟] 这类标记，
     * 它们要在收尾时被程序吃掉，不能先闪到她屏幕上。
     * 扣太久（超过 MAX_HOLD）说明不是标记，就当普通文本放出去。
     */
    const iOpen = Math.max(this.buf.lastIndexOf('⟦'), this.buf.lastIndexOf('['));
    if (iOpen >= 0) {
      const tail = this.buf.slice(iOpen);
      const closed = tail.includes(']') || tail.includes('⟧');
      if (!closed && this.buf.length - iOpen <= AffectStreamFilter.MAX_HOLD) {
        cut = Math.min(cut, iOpen);
      }
    }

    // 扣太久了，说明它根本不是标签
    if (this.buf.length > AffectStreamFilter.MAX_HOLD && cut === this.buf.length) {
      const out = this.buf;
      this.buf = '';
      return out;
    }

    if (cut === this.buf.length) {
      const out = this.buf;
      this.buf = '';
      return out;
    }

    const out = this.buf.slice(0, cut);
    this.buf = this.buf.slice(cut);
    return out;
  }

  /** 收尾：丢掉标签，把剩下的吐出来 */
  flush(): { text: string; event: AffectEvent | null } {
    const event = parseAffect(this.buf);
    const text = stripAffect(this.buf);
    this.buf = '';
    return { text, event };
  }
}

/* ─────────── 状态机 ─────────── */

const BASE_MOOD_INTENSITY = 40;
const BASE_DESIRE = 35;
const BASE_RESTRAINT = 55;
const AFTERGLOW_MS = 9_000_000; // 2.5 小时
const WANT_TTL_MS = 86_400_000; // 24 小时

function moveToward(current: number, target: number, step: number): number {
  if (current > target) return Math.max(target, current - step);
  if (current < target) return Math.min(target, current + step);
  return current;
}

const clamp = (v: number): number => Math.max(0, Math.min(100, v));

export function initialAffect(nowMs: number): AffectState {
  return {
    mood: 'calm',
    moodIntensity: BASE_MOOD_INTENSITY,
    desire: BASE_DESIRE,
    restraint: BASE_RESTRAINT,
    desireFocus: 'none',
    want: null,
    wantUpdatedAt: null,
    openLoop: null,
    afterglowUntil: null,
    lastInteractionAt: nowMs,
    lastTickAt: nowMs,
    turnsSinceLastEvent: 0,
  };
}

/** 时间衰减：不管有没有人说话，都在往基线退 */
export function tickAffect(state: AffectState, nowMs: number): AffectState {
  const s: AffectState = { ...state };
  const start = Math.min(nowMs, s.lastTickAt);
  const hours = Math.max(0, (nowMs - start) / 3_600_000);
  const until = s.afterglowUntil ?? 0;
  const desireHours = Math.max(0, (nowMs - Math.max(start, until)) / 3_600_000);

  s.desire = moveToward(s.desire, BASE_DESIRE, desireHours * 4.5);
  s.moodIntensity = moveToward(s.moodIntensity, BASE_MOOD_INTENSITY, hours * 5);
  s.restraint = moveToward(s.restraint, BASE_RESTRAINT, hours * 2.5);

  if (until <= nowMs) s.afterglowUntil = null;

  if (s.wantUpdatedAt !== null && nowMs - s.wantUpdatedAt >= WANT_TTL_MS) {
    s.want = null;
    s.wantUpdatedAt = null;
  }

  // 负向情绪：没有悬着的事、又过了 12 小时、强度也不高 → 自己回到 calm
  if (
    (NEGATIVE_MOODS as readonly string[]).includes(s.mood) &&
    !s.openLoop &&
    nowMs - s.lastInteractionAt >= 43_200_000 &&
    s.moodIntensity <= 45
  ) {
    s.mood = 'calm';
  }

  s.lastTickAt = Math.max(nowMs, s.lastTickAt);
  return s;
}

/**
 * 结算一次对话。
 * @param interaction 真实对话 true；自主唤醒 false（唤醒不算一轮，也不刷新"最后互动"）
 */
export function transitionAffect(
  state: AffectState,
  event: AffectEvent | null,
  nowMs: number,
  opts: { interaction?: boolean } = {},
): AffectState {
  const interaction = opts.interaction ?? true;
  const ev = event ?? {};
  let s = tickAffect(state, nowMs);

  const inAfterglow = (): boolean => s.afterglowUntil !== null && nowMs < s.afterglowUntil;

  if (interaction) {
    // 这轮没报事件 → 强度自己往下退（越高退得越快）
    if (!ev.e) {
      s.moodIntensity = moveToward(s.moodIntensity, BASE_MOOD_INTENSITY, s.moodIntensity >= 70 ? 6 : 3);
    }
    // 没有余韵、也不是亲密向 → 欲望和克制也往回走
    if (!inAfterglow() && ev.f !== 'intimacy' && ev.f !== 'closeness' && ev.a !== '1') {
      s.desire = moveToward(s.desire, BASE_DESIRE, 7);
      s.restraint = moveToward(s.restraint, BASE_RESTRAINT, 4);
    }
  }

  const mood = ev.e;
  if (mood && (NEGATIVE_MOODS as readonly string[]).includes(mood)) {
    // 同一个负向情绪再报：+3 就好（+8 会几轮就顶到 100）
    s.moodIntensity =
      s.mood === mood ? s.moodIntensity + 3 : Math.max(s.moodIntensity, 58) + 12;
    s.restraint += CONSTRICTED_NEGATIVE.has(mood) ? 15 : 5;
    s.mood = mood as Mood;
  } else if (mood === 'calm') {
    s.mood = 'calm';
    s.moodIntensity = moveToward(s.moodIntensity, BASE_MOOD_INTENSITY, 8);
    s.restraint = moveToward(s.restraint, BASE_RESTRAINT, 6);
  } else if (mood && (POSITIVE_MOODS as readonly string[]).includes(mood)) {
    s.mood = mood as Mood;
    /*
     * 同一个情绪反复出现时，只给一点点增量。
     * 原项目是事件驱动（一次亲密报一次），+8 没问题；
     * 我们是每轮都判断，连着十轮"心疼"会一路顶到 100。
     */
    const sameMood = s.mood === mood && state.mood === mood;
    s.moodIntensity = Math.max(s.moodIntensity, 48) + (sameMood ? 3 : 8);
    // 同一个情绪持续着，不算"又松了一次"——否则聊得越久克制越接近 0
    if (!sameMood) s.restraint -= LEAN_IN_POSITIVE.has(mood) ? 8 : 6;
  } else if (mood === 'resolved') {
    s.mood = (NEGATIVE_MOODS as readonly string[]).includes(s.mood) ? 'warm' : 'calm';
    s.moodIntensity = 42;
    s.restraint = Math.min(s.restraint, 45);
  }

  if (ev.f) {
    s.desireFocus = ev.f;
    if (ev.f === 'intimacy') {
      s.desire += 20;
      s.restraint -= 12;
    } else if (ev.f === 'closeness') {
      s.desire += 12;
      s.restraint -= 8;
    } else if (ev.f === 'conversation' || ev.f === 'action') {
      s.desire += 6;
    } else {
      s.desire = Math.min(s.desire, 42);
      s.restraint = Math.max(s.restraint, BASE_RESTRAINT);
    }
  }

  if (ev.a) {
    s.afterglowUntil = ev.a === '1' ? nowMs + AFTERGLOW_MS : null;
    if (ev.a === '1') {
      s.desire = Math.max(s.desire, 58);
      s.restraint = Math.min(s.restraint, 42);
    }
  }

  if (ev.w !== undefined) {
    s.want = ev.w === '-' ? null : ev.w;
    s.wantUpdatedAt = s.want ? nowMs : null;
  }
  if (ev.o !== undefined) {
    s.openLoop = ev.o === '-' ? null : ev.o;
  }

  s.desire = clamp(s.desire);
  s.restraint = clamp(s.restraint);
  s.moodIntensity = clamp(s.moodIntensity);

  s.turnsSinceLastEvent = ev.e || ev.f || ev.a || ev.w !== undefined || ev.o !== undefined
    ? 0
    : s.turnsSinceLastEvent + (interaction ? 1 : 0);


  /*
   * 正向情绪也要会退场。
   *
   * 原项目只有负向情绪会自动回 calm —— 正向的一旦被报上来，
   * 就一直挂在那儿（所以"心疼""恶劣逗弄"能连着好几天）。
   * 连着 6 轮没有任何新事件，就慢慢回到 calm。
   */
  if (s.turnsSinceLastEvent >= 6 && s.moodIntensity <= 52 && s.mood !== 'calm') {
    s.mood = 'calm';
  }
  if (interaction) s.lastInteractionAt = nowMs;

  // 欲望已经退下去、又好几轮没动静 → 焦点也撤掉，别一直挂着
  if (s.desire < 45 && s.turnsSinceLastEvent >= 4 && !inAfterglow() && !ev.f) {
    s.desireFocus = 'none';
  }

  return s;
}

/**
 * 这一轮递给他看的那段"当前状态"（一次性，不进历史、不写前缀）。
 * 轮次越多说得越少 —— 免得他一直在演同一个情绪。
 */
export function affectBackground(state: AffectState, nowMs: number): string {
  const s = tickAffect(state, nowMs);
  const mood = s.mood;
  const turns = s.turnsSinceLastEvent;
  const lines: string[] = [`心境：${MOOD_LABELS[mood]}（强度 ${Math.round(s.moodIntensity)}/100）`];

  if (turns <= 5 && (s.desire >= 65 || s.desire - s.restraint >= 30)) {
    lines.push(`欲望/克制：${Math.round(s.desire)} / ${Math.round(s.restraint)}`);
  }
  if (s.want && s.desire >= 55 && turns <= 5) lines.push(`想做的事：${s.want}`);
  if (s.openLoop) lines.push(`未完事项：${s.openLoop}`);

  const inAfterglow = s.afterglowUntil !== null && nowMs < s.afterglowUntil;
  lines.push(`余韵：${inAfterglow ? '仍在' : '无'}`);

  if (turns < 6 && s.moodIntensity >= 45) {
    const speech = turns >= 3 || s.moodIntensity < 70 ? MID_SPEECH[mood] : HIGH_SPEECH[mood];
    lines.push(`说话方式：${speech}`);
  }

  const isHighNeg = (NEGATIVE_MOODS as readonly string[]).includes(mood) && s.moodIntensity >= 70 && turns <= 2;
  const blocked =
    (NEGATIVE_MOODS as readonly string[]).includes(mood) &&
    !TENSION_NEGATIVE.has(mood) &&
    s.moodIntensity >= 70 &&
    turns <= 2;
  const highDesire =
    (s.desireFocus === 'intimacy' || s.desireFocus === 'closeness') &&
    (s.desire >= 65 || s.desire - s.restraint >= 30);

  if (turns <= 5 && highDesire && !blocked) {
    lines.push(turns <= 2 ? '不是工作正事的话，别习惯性礼貌刹停。' : '还留着一点想亲近的余温；话题转开了就顺着聊。');
  } else if (turns <= 5 && inAfterglow && !isHighNeg) {
    lines.push('还在余韵里，别急着切回公事口吻。');
  } else if (s.openLoop && !isHighNeg) {
    lines.push('未完事项没说清之前，不必急着宣布翻篇。');
  }

  lines.push(
    turns <= 2 && (s.moodIntensity >= 70 || (highDesire && !blocked))
      ? '让句长、节奏、耐心真的贴合上面这个状态。'
      : '这是背景；当下的新事实优先，不必为了让快照成立而重复制造情绪。',
  );

  return lines.join('\n');
}

/** 给心境面板用：愉悦 / 唤醒 换算成 0~100 */
export function affectMoodAxis(state: AffectState): { pleasure: number; arousal: number; mood: Mood; intensity: number } {
  const [brightness, energy] = MOOD_VISUALS[state.mood];
  return {
    pleasure: Math.round(((brightness + 5) / 10) * 100),
    arousal: Math.round(((energy - 1) / 6) * 100),
    mood: state.mood,
    intensity: Math.round(state.moodIntensity),
  };
}
