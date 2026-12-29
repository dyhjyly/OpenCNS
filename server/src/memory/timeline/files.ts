import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { many } from '../../db/pool.js';

/**
 * 周记 / 月记的文件夹。
 *
 * 林遇定的：周记、月记挪进文件夹，不再每轮出现在上下文里。
 * 他想看哪一段，自己用 recall_timeline 按时间段翻。
 *
 * 文件名：week-2026-12-22_2026-12-28.md / month-2026-12-01_2026-12-31.md
 * 数据库的 timeline_periods 还留着当索引（聊天记录切断也靠它），
 * 正文以文件为准。
 */

const JOURNAL_DIR = path.resolve(process.cwd(), 'data/journals');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_RE = /^(week|month)-(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.md$/;

export interface JournalPeriod {
  kind: 'week' | 'month';
  start: string;
  end: string;
  file: string;
}

function fileName(kind: 'week' | 'month', start: string, end: string): string {
  return `${kind}-${start}_${end}.md`;
}

/** 把一个周期的正文写进文件夹 */
export async function syncPeriodFile(
  kind: 'week' | 'month',
  start: string,
  end: string,
  content: string,
): Promise<void> {
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) return;
  await mkdir(JOURNAL_DIR, { recursive: true });
  const title = kind === 'week' ? `# 周记 ${start} ~ ${end}` : `# 月记 ${start} ~ ${end}`;
  await writeFile(path.join(JOURNAL_DIR, fileName(kind, start, end)), `${title}\n\n${content}\n`, 'utf8');
}

/** 把库里所有周期同步成文件（启动、补建后调用） */
export async function syncAllPeriodFiles(): Promise<number> {
  const rows = await many<{ kind: 'week' | 'month'; period_start: string; period_end: string; content: string }>(
    `select kind, period_start::text as period_start, period_end::text as period_end, content
       from timeline_periods
      order by period_start`,
  );
  for (const r of rows) {
    await syncPeriodFile(r.kind, r.period_start, r.period_end, r.content);
  }
  return rows.length;
}

/** 文件夹里有哪些周记 / 月记（按时段从近到远） */
export async function listPeriods(): Promise<JournalPeriod[]> {
  let names: string[] = [];
  try {
    names = await readdir(JOURNAL_DIR);
  } catch {
    return [];
  }
  const out: JournalPeriod[] = [];
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (!m) continue;
    out.push({ kind: m[1] as 'week' | 'month', start: m[2]!, end: m[3]!, file: name });
  }
  out.sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
  return out;
}

/** 读一个周期的正文（文件是正文；文件没了就从库里补写一份） */
export async function readPeriodContent(p: JournalPeriod): Promise<string> {
  try {
    return await readFile(path.join(JOURNAL_DIR, p.file), 'utf8');
  } catch {
    await syncAllPeriodFiles().catch(() => 0);
    try {
      return await readFile(path.join(JOURNAL_DIR, p.file), 'utf8');
    } catch {
      return '';
    }
  }
}
