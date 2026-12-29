import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { log } from '../logger.js';

/**
 * 「他做的」文件夹：他写/生成的网页和文件都放这里。
 *
 * 林遇要的：他可以用工具写文件、生成网页，她能在前端直接打开 / 保存 / 删掉。
 * 约束：只能写这个文件夹（防目录穿越）、只允许几种文本后缀、单份不超过 400KB。
 */

const PAGES_DIR = path.resolve(process.cwd(), 'data/pages');
const MAX_BYTES = 400 * 1024;
const ALLOWED_EXT = new Set(['.html', '.htm', '.md', '.txt', '.svg', '.json', '.csv', '.css']);
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_\- .()（）·]{0,79}$/u;

export interface PageFile {
  name: string;
  size: number;
  updatedAt: string;
  title: string;
  kind: 'page' | 'file';
}

function extOf(name: string): string {
  return path.extname(name).toLowerCase();
}

function kindOf(name: string): 'page' | 'file' {
  const ext = extOf(name);
  return ext === '.html' || ext === '.htm' ? 'page' : 'file';
}

/** 清洗文件名：去掉路径符号，只留安全的基名 + 允许的后缀 */
export function safeName(raw: string): string | null {
  let name = String(raw ?? '')
    .trim()
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ');
  if (!name) return null;
  const ext = extOf(name);
  if (!ALLOWED_EXT.has(ext)) return null;
  const base = name.slice(0, name.length - ext.length).trim() || '未命名';
  if (!NAME_RE.test(base)) return null;
  return `${base.slice(0, 60)}${ext}`;
}

export function mimeOf(name: string): string {
  switch (extOf(name)) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    default:
      return 'text/plain; charset=utf-8';
  }
}

async function ensureDir(): Promise<void> {
  await mkdir(PAGES_DIR, { recursive: true });
}

async function titleOf(full: string, name: string): Promise<string> {
  if (!kindOf(name).startsWith('page')) return name;
  try {
    const head = (await readFile(full, 'utf8')).slice(0, 20_000);
    const m = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(head);
    return m?.[1]?.trim() || name;
  } catch {
    return name;
  }
}

async function describe(full: string, name: string): Promise<PageFile> {
  const st = await stat(full);
  return {
    name,
    size: st.size,
    updatedAt: st.mtime.toISOString(),
    title: await titleOf(full, name),
    kind: kindOf(name),
  };
}

/** 写一份文件（同名覆盖） */
export async function savePage(nameRaw: string, content: string): Promise<PageFile> {
  const name = safeName(nameRaw);
  if (!name) {
    throw new Error('文件名不太对：只支持 .html/.htm/.md/.txt/.svg/.json/.csv/.css，不能带路径，长度别超过 80 字');
  }
  const text = String(content ?? '');
  if (!text.trim()) throw new Error('内容是空的，我没写');
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('内容太大了（单份上限 400KB）');
  await ensureDir();
  const full = path.join(PAGES_DIR, name);
  await writeFile(full, text, 'utf8');
  log.info('他写了一份东西', { name, chars: text.length, kind: kindOf(name) });
  return describe(full, name);
}

/** 他写过哪些东西（新的在前） */
export async function listPages(): Promise<PageFile[]> {
  let names: string[] = [];
  try {
    names = await readdir(PAGES_DIR);
  } catch {
    return [];
  }
  const out: (PageFile & { mtime: number })[] = [];
  for (const name of names) {
    const safe = safeName(name);
    if (!safe) continue;
    const full = path.join(PAGES_DIR, safe);
    try {
      const st = await stat(full);
      if (!st.isFile()) continue;
      out.push({ ...(await describe(full, safe)), mtime: st.mtimeMs });
    } catch {
      /* 单个文件读不到不影响 */
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.map(({ mtime: _mtime, ...rest }) => rest);
}

/** 读一份文件（给前端的「打开 / 保存」） */
export async function readPage(nameRaw: string): Promise<{ name: string; content: string; mime: string } | null> {
  const name = safeName(nameRaw);
  if (!name) return null;
  try {
    const content = await readFile(path.join(PAGES_DIR, name), 'utf8');
    return { name, content, mime: mimeOf(name) };
  } catch {
    return null;
  }
}

/** 删掉一份（她从前端点的） */
export async function deletePage(nameRaw: string): Promise<boolean> {
  const name = safeName(nameRaw);
  if (!name) return false;
  try {
    await unlink(path.join(PAGES_DIR, name));
    log.info('她删掉了他做的东西', { name });
    return true;
  } catch {
    return false;
  }
}
