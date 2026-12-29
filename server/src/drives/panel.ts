import { one } from '../db/pool.js';
import { listDrives } from './state.js';
import { DRIVES, DRIVE_BY_KEY, bandOf } from './definitions.js';
import { GATE_LIMITS } from './gates.js';

/**
 * 欲望面板：把他这边的十二维状态摊开给她看。
 *
 * 心境状态机移除之后，这里就只剩欲望了：
 *   · 全部 12 维按 关系 / 认知 / 闸门 三层排开，每维给数值、相对上一次的变化、来由
 *   · 真心话：最近一条醒来时写下的经历
 *   · 愿望清单：高出基线最多的两维，出口在做什么
 *
 * 一条原则不变：每个数字都要能回答"它是怎么来的"。
 */

export interface MindDrive {
  key: string;
  label: string;
  layer: string;
  /** 0~100 */
  value: number;
  /** 基线 0~100 */
  baseline: number;
  /** 相对上一次变化的百分点（正数涨） */
  delta: number;
  band: string;
  /** 这一轮为什么涨/落（没有就是空的） */
  reason: string;
  /** 这一维平时指向什么行动 */
  doing: string;
  /** 没有来由时显示的原始信号说明 */
  signal: string;
  /** 闸门是否正在压着主动行为（只有 累 / 烦 会 true） */
  blocked: boolean;
}

export interface MindPanel {
  at: string;
  sinceLastWakeMinutes: number | null;
  lastWakeDecision: string | null;
  drives: MindDrive[];
  truth: { text: string; at: string; kind: string } | null;
  wishes: { rank: number; text: string; from: string }[];
}

const GATE_THRESHOLD: Record<string, number> = {
  fatigue: GATE_LIMITS.fatigueMax,
  irritation: GATE_LIMITS.irritationMax,
};

export async function getMindPanel(): Promise<MindPanel> {
  const rows = await listDrives().catch(() => []);
  const byKey = new Map(rows.map((d) => [d.drive_key, d]));

  const drives: MindDrive[] = DRIVES.map((def) => {
    const d = byKey.get(def.key);
    const v = d ? Number(d.value) : def.baseline;
    return {
      key: def.key,
      label: def.label,
      layer: def.layer,
      value: Math.round(v * 100),
      baseline: Math.round(def.baseline * 100),
      delta: d ? Math.round((Number(d.trend) || 0) * 100) : 0,
      band: bandOf(v),
      reason: d?.last_reason_text?.trim() || '',
      doing: def.outlet,
      signal: def.signal,
      blocked: def.key in GATE_THRESHOLD ? v > GATE_THRESHOLD[def.key]! : false,
    };
  });

  // 距上次醒来
  const lastWake = await one<{ created_at: string; decision: string | null }>(
    `select created_at, decision from wake_log order by created_at desc limit 1`,
  ).catch(() => null);
  const sinceLastWakeMinutes = lastWake
    ? Math.max(0, Math.round((Date.now() - new Date(lastWake.created_at).getTime()) / 60_000))
    : null;

  // 真心话：他自己最近写下的那句话（醒来的经历）
  let truth: MindPanel['truth'] = null;
  try {
    const e = await one<{ content: string; ingested_at: string }>(
      `select content, ingested_at from memory_items
        where kind = 'experience' and origin = 'auto' and state = 'active'
        order by ingested_at desc limit 1`,
    );
    if (e) truth = { text: e.content, at: e.ingested_at, kind: '醒来时写的' };
  } catch (err) {
    /* 读不到真心话不影响面板 */
  }

  // 愿望清单：现在最想做的两件，来自高出基线最多的两维的出口。
  // 闸门层（累 / 烦）不算愿望 —— 它们的"出口"是"压低主动行为"。
  const WISH_EXCLUDE = new Set(['fatigue', 'irritation']);
  const wishes = rows
    .filter((d) => !WISH_EXCLUDE.has(d.drive_key))
    .filter((d) => d.value - d.baseline > 0.03)
    .sort((a, b) => b.value - b.baseline - (a.value - a.baseline))
    .slice(0, 2)
    .map((d, i) => ({
      rank: i + 1,
      text: DRIVE_BY_KEY.get(d.drive_key)?.outlet ?? '',
      from: DRIVE_BY_KEY.get(d.drive_key)?.label ?? d.drive_key,
    }))
    .filter((w) => w.text && !w.text.startsWith('（'));

  return {
    at: new Date().toISOString(),
    sinceLastWakeMinutes,
    lastWakeDecision: lastWake?.decision ?? null,
    drives,
    truth,
    wishes,
  };
}
