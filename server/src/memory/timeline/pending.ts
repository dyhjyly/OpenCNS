import { getSetting, setSetting } from '../../settings/index.js';
import { many } from '../../db/pool.js';

/**
 * 周一凌晨写完周记、聊天记录切断之后，把前两周的周记递给他看一次。
 *
 * 平时周记/月记只躺在文件夹里（用 recall_timeline 按时间段翻）。
 * 只有这一次是"主动递到眼前"——递过就清空，不会反复出现。
 */

const PENDING_KEY = 'timeline.pending_journals';

/** 排好待递的周记：最近两篇周记（上周、上上周） */
export async function queueMondayJournals(): Promise<string> {
  const weeks = await many<{ period_start: string; period_end: string; content: string }>(
    `select period_start::text as period_start, period_end::text as period_end, content
       from timeline_periods
      where kind = 'week'
      order by period_start desc
      limit 2`,
  ).catch(() => []);
  if (weeks.length === 0) return '';
  const text = weeks
    .map((w) => `【${w.period_start} ~ ${w.period_end} 的周记】\n${w.content}`)
    .join('\n\n');
  await setSetting(PENDING_KEY, text);
  return text;
}

/** 取出待递的周记并清空（只递一次） */
export async function takePendingJournals(): Promise<string> {
  const raw = String(getSetting(PENDING_KEY, '') ?? '').trim();
  if (!raw) return '';
  await setSetting(PENDING_KEY, '');
  return [
    '【我前两周写下的周记（递给我看一次）】',
    raw,
    '（这是我写给自己的，不是小鱼刚说的话；以后我想翻哪一段，就用 recall_timeline 按时间段找。）',
  ].join('\n');
}
