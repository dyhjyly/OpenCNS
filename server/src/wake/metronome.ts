import { one } from '../db/pool.js';
import { getSetting } from '../settings/index.js';

/**
 * 节拍器 —— 决定"什么时候给他一个机会窗"。
 *
 * 构想原话：
 *   「每隔50分钟给 LLM 一个'机会窗'，既是缓存保活，又是给他自己的空间。
 *     但在 user 说话时，自动静默，在对话结束五分钟后才开始计算50分钟。」
 *
 * 关键纪律（第三铁律）：**欲望永不当第二个闹钟**。
 * 这里只看时间，不看任何欲望数值 —— 欲望只决定"醒来之后想干什么"。
 */

export const WAKE_INTERVAL_MS = 120 * 60_000;
/**
 * 她说完话之后，先安静这么久，再开始算 2 小时。
 *
 * 原本是 5 分钟（构想里写的"对话结束五分钟后"）。但实测下来这太短：
 * 她聊到一半去倒杯水、看一会儿别的，六七分钟没说话，节拍器就以为"对话结束了"，
 * 可能在他俩正聊着的时候把他叫醒。
 *
 * 15 分钟才更像"她真的不在了"。
 */
export const QUIET_AFTER_MS = 15 * 60_000;

export interface MetronomeState {
  now: Date;
  lastHerMessageAt: Date | null;
  lastWakeAt: Date | null;
  /** 距她最后一条消息多久 */
  silentMs: number | null;
  /** 距最近一次机会窗多久（与她最后一条消息取较晚者） */
  sinceAnchorMs: number | null;
  due: boolean;
  reason: string;
}

export async function inspectMetronome(): Promise<MetronomeState> {
  const now = new Date();

  const row = await one<{ last_msg: string | null; last_wake: string | null }>(
    `select
       (select max(event_time) from messages where role = 'user') as last_msg,
       (select max(created_at) from wake_log) as last_wake`,
  );

  const lastHerMessageAt = row?.last_msg ? new Date(row.last_msg) : null;
  const lastWakeAt = row?.last_wake ? new Date(row.last_wake) : null;

  const silentMs = lastHerMessageAt ? now.getTime() - lastHerMessageAt.getTime() : null;
  const anchor = Math.max(lastHerMessageAt?.getTime() ?? 0, lastWakeAt?.getTime() ?? 0);
  const sinceAnchorMs = anchor > 0 ? now.getTime() - anchor : null;

  let due = false;
  let reason = '';

  const nextRaw = String(getSetting('wake.next_at', '') ?? '').trim();
  const nextAt = nextRaw ? new Date(nextRaw).getTime() : NaN;

  if (Number.isFinite(nextAt) && nextAt <= now.getTime()) {
    /*
     * 他定的闹钟到点了 —— 即使她刚说过话也要响。
     *
     * 之前"她刚说过话就静默"的判断在前面，把闹钟整个盖掉了：
     * 他定了 10 分钟，可她一直在聊，闹钟就得等她安静 15 分钟才响，
     * 看起来就像"定的 10 分钟从来没响过"。
     * 她说话时会给一张小纸条让他决定关不关；没关，就按时响。
     */
    due = true;
    reason = '到他自己定的醒来时间了';
  } else if (silentMs !== null && silentMs < QUIET_AFTER_MS) {
    reason = '她刚说过话，节拍器静默';
  } else if (sinceAnchorMs === null) {
    due = true;
    reason = '还没有任何对话记录，可以开第一个机会窗';
  } else if (Number.isFinite(nextAt)) {
    const leftMin = Math.max(1, Math.round((nextAt - now.getTime()) / 60_000));
    const when = new Date(nextRaw).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    due = false;
    reason = `他自己定了下次醒来：${when}（还有约 ${leftMin} 分钟）`;
  } else if (sinceAnchorMs < WAKE_INTERVAL_MS) {
    const leftMin = Math.round((WAKE_INTERVAL_MS - sinceAnchorMs) / 60_000);
    reason = leftMin < 60 ? `还没到 2 小时，还差约 ${leftMin} 分钟` : `还没到 2 小时，还差约 ${(leftMin / 60).toFixed(1)} 小时`;
  } else {
    due = true;
    reason = '机会窗到了';
  }

  return { now, lastHerMessageAt, lastWakeAt, silentMs, sinceAnchorMs, due, reason };
}

/** 记录一次机会窗（无论是否叫醒模型） */
export async function recordWake(input: {
  decision: string | null;
  actions?: string[];
  skippedReason?: string;
  signals: unknown;
  modelCalls: number;
  driveSnapshot: unknown;
  /** 是不是手动强制叫醒的（room 页要标出来，免得被当成"他自己乱醒"） */
  forced?: boolean;
}): Promise<number> {
  const row = await one<{ id: string }>(
    `insert into wake_log (scheduled_at, fired_at, signals, decision, actions, skipped_reason, model_calls, drive_snapshot, forced)
     values (now(), now(), $1::jsonb, $2, $3::jsonb, $4, $5, $6::jsonb, $7)
     returning id`,
    [
      JSON.stringify(input.signals ?? {}),
      input.decision,
      JSON.stringify(input.actions ?? []),
      input.skippedReason ?? null,
      input.modelCalls,
      JSON.stringify(input.driveSnapshot ?? {}),
      input.forced ?? false,
    ],
  );
  return Number(row?.id ?? 0);
}
