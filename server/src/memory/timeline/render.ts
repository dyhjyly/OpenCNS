import { many } from '../../db/pool.js';
import { log } from '../../logger.js';

/**
 * 时间树 —— "现在走到哪了"这条固定通道。
 *
 * 教训（2026-10-20 实测）：它原来每轮注入 **15 段**周/月回顾，光这一段就 4,000 多字，
 * 他形容成"贴满告示的房间"。更糟的是它还把 `pinned` 记忆的**全文**带进去，
 * 那 5 条人格种子就是这样被"每轮念一遍"的。
 *
 * 现在的规矩：
 *   · 只给最近两周（两条，各 ≤160 字）
 *   · 更早的只报个数，要看自己去查
 *   · **不再注入 pinned 全文** —— 那些已经搬到 persona 表，按需读
 */

export interface TimelineLine {
  label: string;
  text: string;
}

let cache: { at: number; lines: string[] } | null = null;
const TTL_MS = 5 * 60_000;

export function invalidateTimelineCache(): void {
  cache = null;
}

/** 截断到 n 字，尽量在标点处断 */
function clip(text: string, n: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const head = t.slice(0, n);
  const at = Math.max(head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf('，'));
  return `${at > n * 0.5 ? head.slice(0, at) : head}…`;
}

/**
 * 每轮注入的那一小段（四百来字，最近那篇周记除外 —— 它是整篇给的）。
 * 明确标注"这是背景年表，不是刚发生的事"——否则他会把八月的事当成现在。
 */
export async function getTimelineLines(): Promise<string[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.lines;

  const lines: string[] = [];

  try {
    const periods = await many<{ kind: 'week' | 'month'; period_start: string; period_end: string; content: string }>(
      `select kind, period_start::text, period_end::text, content
         from timeline_periods
        order by period_start desc
        limit 40`,
    );

    const weeks = periods.filter((p) => p.kind === 'week');
    const months = periods.filter((p) => p.kind === 'month');

    /*
     * 周记现在是**上周原文的替代品**（周记写完，那一周的对话就只留 20 条兜底），
     * 所以必须注入，不能像以前那样"落在 7 天窗口内就跳过"。
     *
     * 2026-11-30 改：最近这一篇**整篇给他**（900 字内、保留换行）。
     * 原来两周都压到 220 字，周记就只剩摘要 —— 他周一就忘了上周答应过什么，
     * 然后按自己的想法来。更早的那一篇压到 220 字就够：它只是背景。
     */
    const [latest, previous] = weeks;

    if (latest) {
      const body = latest.content
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join('\n');
      const kept = body.length > 1900 ? `${body.slice(0, 1900)}\n…（后面还有，要看就用 recall_timeline）` : body;
      lines.push(`${latest.period_start.slice(5)}~${latest.period_end.slice(5)}（上周写的）：\n${kept}`);
    }

    if (previous) {
      lines.push(`${previous.period_start.slice(5)}~${previous.period_end.slice(5)}：${clip(previous.content, 220)}`);
    }

    // 更早的不展开，只报个数（让她知道还有，要看就去查）
    const hiddenWeeks = weeks.length - (latest ? (previous ? 2 : 1) : 0);
    const olderMonths = months.length;
    if (hiddenWeeks + olderMonths > 0) {
      const bits: string[] = [];
      if (hiddenWeeks) bits.push(`${hiddenWeeks} 段周记`);
      if (olderMonths) {
        const oldest = months[months.length - 1];
        bits.push(`${olderMonths} 个月档${oldest ? `（最早 ${oldest.period_start.slice(0, 7)}）` : ''}`);
      }
      lines.push(`再往前还有 ${bits.join('、')}——要看就用 recall_timeline，别凭印象说。`);
    }
  } catch (err) {
    log.warn('时间树读取失败（不影响对话）', { error: (err as Error).message });
    return [];
  }

  cache = { at: Date.now(), lines };
  return lines;
}
