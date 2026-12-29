/**
 * 唤醒回路用到的两个类型（原来挂在 decide.ts 里；那个文件只剩一段
 * 不参与运行的旧提示词，已删除）。
 */

export type WakeDecision =
  | 'reach_out'
  | 'own_work'
  | 'rest'
  | 'stay_quiet'
  | 'read_notes'
  | 'hide_surprise'
  | 'social'
  | 'mixed';

/** 三信号：想不想她 / 有没有想做的事 / 该不该休息 */
export interface WakeSignals {
  wantHer: number;
  wantDo: number;
  shouldRest: number;
  detail: { key: string; band: string; reason: string }[];
}

export interface WakeOutcome {
  decision: WakeDecision;
  /** 这一轮实际做的那几件（动作名，便于展示与统计） */
  actions: string[];
  reason: string;
  message?: string;
  did?: string;
  surprise?: string;
  /** 他这次发了几条动态 */
  momentIds: string[];
  /** 他有没有拍拍她 */
  patted: boolean;
  /** 他评论了几条 */
  commented: number;
  modelCalls: number;
  gateBlocked: string[];
  experienceId?: string;
  outboxQueued: boolean;
  satisfaction: string[];
}
