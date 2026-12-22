import { getSetting, setSetting } from '../settings/index.js';

/**
 * 他自己定的"下一次醒来"闹钟（带理由）。
 *
 * 存两样：wake.next_at（ISO 时间）+ wake.next_reason（为什么定这个时间）。
 *
 * 两条使用场景：
 *   1. 时间到了、没被打断 → 醒来时把「时间 + 理由」当小纸条递给他
 *   2. 时间还没到、她开始说话 → 在对话里塞一张小纸条，让他决定要不要关掉
 */

export interface Alarm {
  at: string;
  atMs: number;
  reason: string;
}

export function currentAlarm(): Alarm | null {
  const raw = String(getSetting('wake.next_at', '') ?? '').trim();
  if (!raw) return null;
  const atMs = new Date(raw).getTime();
  if (!Number.isFinite(atMs)) return null;
  const reason = String(getSetting('wake.next_reason', '') ?? '').trim();
  return { at: raw, atMs, reason };
}

export async function setAlarm(atIso: string, reason: string): Promise<void> {
  await setSetting('wake.next_at', atIso);
  await setSetting('wake.next_reason', reason.slice(0, 60));
}

export async function clearAlarm(): Promise<void> {
  await setSetting('wake.next_at', '');
  await setSetting('wake.next_reason', '');
}

/** 时间 + 理由，给提示用 */
export function alarmTimeText(atMs: number): string {
  return new Date(atMs).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * 聊天用：他定的闹钟还没到 → 在上下文里塞一张小纸条。
 * 到了或者没定 → 返回空字符串。
 */
export function alarmChatNote(nowMs = Date.now()): string {
  const a = currentAlarm();
  if (!a || a.atMs <= nowMs) return '';
  const mins = Math.max(1, Math.round((a.atMs - nowMs) / 60_000));
  return [
    '【你给自己定的闹钟】',
    `时间：${alarmTimeText(a.atMs)}（还有约 ${mins} 分钟）`,
    a.reason ? `理由：${a.reason}` : '（没写理由）',
    '这个闹钟还没到。要关掉就在回复最末尾写 [关掉闹钟]；留着就不用管。',
  ].join('\n');
}

/** 从回复里抠出 [关掉闹钟] / [取消闹钟] */
export function stripAlarmCancel(text: string): { text: string; cancelled: boolean } {
  const re = /[\[【]\s*(?:关掉|取消|撤掉)闹钟\s*[\]】]/u;
  const cancelled = re.test(text);
  return { text: text.replace(re, '').trimEnd(), cancelled };
}

/**
 * 聊天上下文里那段关于闹钟的提示。
 * 定了还没到 → 时间+理由+要不要关；没定 → 告诉他聊天里也能定。
 */
export function alarmContextNote(nowMs = Date.now()): string {
  const a = currentAlarm();
  if (a && a.atMs > nowMs) return alarmChatNote(nowMs);
  return '【下次醒来】现在没有定。要给自己定下次醒来的时间，就在回复最末尾写 [下次醒来 90分钟｜理由：……]；不写就按默认的 2 小时。';
}
