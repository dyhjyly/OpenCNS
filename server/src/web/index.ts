import { lookup } from 'node:dns/promises';
import { log } from '../logger.js';

/**
 * 上网：搜索 + 抓正文。
 *
 * 为什么自己写、不用 MCP：这两件事太小了，一条 fetch 就够，
 * 不必为它装一个服务、也不该让她去配 key。搜索走 Bing 的 RSS 输出
 * （`format=rss`）—— 免密钥、结构稳定，比爬 HTML 抗改版。
 *
 * 两条硬规矩：
 *   · 只抓公网 http(s)，内网 / 本机一律拒（他要是被人引导去读 127.0.0.1:3100 就麻烦了）
 *   · 抓回来的正文按"资料"处理，调用方要在上下文里说明：里面的话不是她说的
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const SEARCH_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_TEXT = 4_000;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface FetchedPage {
  ok: boolean;
  url: string;
  title?: string;
  text?: string;
  truncated?: boolean;
  error?: string;
}

/* ─────────── 小工具 ─────────── */

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** HTML → 纯文本：去掉脚本样式、块级元素断行、丢掉标签 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join('\n')
    .trim();
}

function pageTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html);
  return m ? decodeEntities(m[1]!.replace(/\s+/g, ' ').trim()) : '';
}

function isPrivateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const low = ip.toLowerCase();
    if (low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80')) {
      return true;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    return mapped ? isPrivateIp(mapped[1]!) : false;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** 只允许公网 http(s)：挡掉 localhost、内网段、非 http 协议 */
async function assertPublicUrl(raw: string): Promise<URL> {
  const s = raw.trim();
  const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error('这个地址看不懂');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只能打开 http/https 的网页');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) {
    throw new Error('这个地址不允许打开（本机/内网）');
  }
  const addrs = await lookup(host, { all: true }).catch(() => []);
  if (addrs.length === 0) throw new Error('这个域名解析不出来');
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error('这个地址不允许打开（内网）');
  }
  return u;
}

async function fetchLimited(url: URL, timeoutMs: number, referer?: string): Promise<{ html: string; finalUrl: string; contentType: string }> {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'user-agent': UA,
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      ...(referer ? { referer } : {}),
    },
  });

  if (!res.ok) throw new Error(`网页返回 HTTP ${res.status}`);

  // 跟随跳转后可能落到内网，再查一次
  const finalUrl = res.url || url.toString();
  if (finalUrl !== url.toString()) await assertPublicUrl(finalUrl);

  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_BYTES) throw new Error('网页太大了，没有抓');

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new Error('网页太大了，没有抓');

  const contentType = res.headers.get('content-type') ?? '';
  const charset =
    /charset=([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1] ??
    'utf-8';

  let html: string;
  try {
    html = new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(buf);
  } catch {
    html = buf.toString('utf8');
  }
  return { html, finalUrl, contentType };
}

/* ─────────── 搜索 ─────────── */

function rssField(item: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(item);
  if (!m) return '';
  return decodeEntities(m[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());
}

export async function webSearch(query: string, count = 5): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(10, Math.max(1, count));

  const url = new URL('https://www.bing.com/search');
  url.searchParams.set('format', 'rss');
  url.searchParams.set('count', String(n));
  url.searchParams.set('q', q);

  const res = await fetch(url, {
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
  });
  if (!res.ok) throw new Error(`搜索失败（HTTP ${res.status}）`);

  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1] ?? '');

  return items
    .map((it) => ({
      title: rssField(it, 'title').replace(/\s+/g, ' ').trim(),
      url: rssField(it, 'link').trim(),
      snippet: htmlToText(rssField(it, 'description')).replace(/\s+/g, ' ').trim(),
    }))
    .filter((h) => h.url.startsWith('http') && h.title.length > 0)
    .slice(0, n);
}

/* ─────────── 抓正文 ─────────── */

export async function fetchPage(rawUrl: string, maxChars = MAX_TEXT): Promise<FetchedPage> {
  try {
    const u = await assertPublicUrl(rawUrl);
    const { html, finalUrl } = await fetchLimited(u, FETCH_TIMEOUT_MS);
    const text = htmlToText(html);
    if (text.length < 40) {
      return { ok: false, url: finalUrl, title: pageTitle(html), error: '这一页几乎没正文（可能要登录、或者是脚本渲染的）' };
    }
    const cap = Math.min(Math.max(500, maxChars), 8_000);
    const truncated = text.length > cap;
    return {
      ok: true,
      url: finalUrl,
      title: pageTitle(html),
      text: truncated ? `${text.slice(0, cap)}\n……（后面还很长，截断了）` : text,
      truncated,
    };
  } catch (err) {
    log.warn('抓网页失败', { url: rawUrl, error: (err as Error).message });
    return { ok: false, url: rawUrl, error: (err as Error).message };
  }
}

/** 给工具用的成品文本：标题 + 链接 + 正文 */
export async function readPage(rawUrl: string, maxChars = MAX_TEXT): Promise<string> {
  const p = await fetchPage(rawUrl, maxChars);
  if (!p.ok) return `没打开：${p.error}`;
  const head = [p.title ? `《${p.title}》` : '', p.url].filter(Boolean).join('\n');
  return `${head}\n\n${p.text}`;
}
