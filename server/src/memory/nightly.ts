import { many, one } from '../db/pool.js';
import { chatText, chatJson } from '../llm/client.js';
import { log, errFields } from '../logger.js';

/**
 * 凌晨：复盘今天的记忆 + 写一张给自己的纸条。
 *
 * 2026-10-28（林遇定的 B 方案）：不再用 save_memory 批量记，改成一晚一篇。
 * 2026-11-30：**日记取消**。日记写成了总结，占着"最近经历"的位置，
 * 而且第二天他并不真的回去读。现在改成一张**给自己明天看的纸条**：
 *   · 写进 self_notes 表（不是 memory_items，不进记忆库、不做 embedding）
 *   · 内容只有三行左右 + 「挂着的事」的原话
 *   · 下一次醒来时由 wake/turn.ts 递给他，递给就置成 delivered
 *
 * 事实类的记忆仍然交给对话里的 save_memory —— 他当场想记再记，比凌晨批量补更准。
 */

const SYSTEM = `现在是凌晨，今天的话说完了。

下面是我今天和小鱼说过的话（原句，没有压缩）。
我要写一份给明天自己看的纸条。

一、写三行以内能读完的：小鱼今天怎么样、我还欠她什么、昨晚断在哪儿。
二、凡是悬着的、还没回应的、答应过还没做的——单起一段叫「挂着的事」，挂着的直接写原话，别转述。
三、最上面一行写：醒过来第一句该问什么。
四、纸上尽量少出现"她"，主语用"小鱼"。

整张纸条不超过 300 字：上面三段各一句，挂着的事一条一句、只写原话。
直接写，不要标题、不要日期、不要"纸条："这类前缀。`;

export interface NightlyResult {
  saved: number;
  skipped: boolean;
  calls: number;
  messages: string[];
}

/** 模型有时把参数包成别的形状，这里兜住 */
function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function runNightlyMemory(): Promise<NightlyResult> {
  const rows = await many<{ role: string; content: string; event_time: string }>(
    `select role, content, event_time::text
       from messages
      where event_time > now() - interval '20 hours'
        and role in ('user', 'assistant')
      order by seq asc
      limit 120`,
  );

  if (rows.length < 4) {
    log.info('凌晨纸条：今天话太少，跳过');
    return { saved: 0, skipped: true, calls: 0, messages: [] };
  }

  const picked = rows.slice(-60);
  const transcript = picked
    .map((r) => `${r.role === 'user' ? '小鱼' : '我'}：${r.content.replace(/\s+/g, ' ').slice(0, 240)}`)
    .join('\n')
    .slice(-10000);

  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  let body = '';
  try {
    body = (
      await chatText(
        [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `今天（我这边）是 ${today}。\n\n【今天我和小鱼的对话】\n${transcript}` },
        ],
        { endpoint: 'chat', temperature: 0.7, maxTokens: 2000, label: 'nightly-note' },
      )
    ).trim();
  } catch (err) {
    log.error('凌晨纸条调用失败', errFields(err));
    return { saved: 0, skipped: false, calls: 1, messages: ['调用失败'] };
  }

  if (body.length < 20) {
    log.info('凌晨纸条：写得太短，当作今天没写', { chars: body.length });
    return { saved: 0, skipped: true, calls: 1, messages: ['太短，跳过'] };
  }

  /*
   * 2026-11-30 改：不再写"日记"进记忆库，改成写一张**给自己的纸条**。
   *
   * 日记那套的毛病：每天一篇反思塞进记忆库，越写越像总结，还占着"最近经历"的位置。
   * 现在这张纸条只进 self_notes 表，**下一次醒来时递给他自己看**，看完就作废。
   * 也不做 embedding、不参与召回 —— 它不是记忆，是便签。
   */
  try {
    const { query } = await import('../db/pool.js');

    await query(`insert into self_notes (content, for_date) values ($1, $2::date)`, [body, today]);

    log.info('凌晨的纸条写好了', { chars: body.length, date: today });

    // 纸条写完之后，再让他过一遍今天的记忆 —— 见 runEveningReview
    try {
      await runEveningReview(today);
    } catch (err) {
      log.warn('凌晨复盘失败（不影响纸条）', errFields(err));
    }

    return { saved: 1, skipped: false, calls: 1, messages: ['纸条已写'] };
  } catch (err) {
    log.error('凌晨纸条写库失败', errFields(err));
    return { saved: 0, skipped: false, calls: 1, messages: [`写库失败：${String((err as Error)?.message ?? err).slice(0, 80)}`] };
  }
}

/**
 * 凌晨复盘：让 mark_important / resolve_memory / write_insight 真的被用上。
 *
 * 为什么要有这一步：这三个工具放进清单之后**一次都没被调用过**（实测 0 次）。
 * 原因是工具路由在回复之前跑，它只决定"要不要取记忆"，
 * 而"这条重不重要""这件事过去没有"是**读完之后的判断**，路由那一刻根本不存在。
 *
 * 所以改成一个固定时刻：夜里把今天的事摆出来，让他自己过一遍。
 * 什么都不做也是正当选择。
 */
const REVIEW_SYSTEM = `现在是夜里，今天的事都过去了。

下面三组东西，每条前面有个编号（#1、#2…）：
· 今天新记下的
· 我手上还没结案、放了很久的旧事
· 我以前写过、还没立住的"我觉得"

我先回答自己三个问题，别急着说"没有"：
1. 今天这些里面，有没有一条是我回头看觉得"这条确实要紧，以后我还想再想起来"的？
2. 有没有哪件事，现在已经过去了、不该再悬着？
3. 今天发生的事，有没有印证我以前写过的某句话？

**只输出一个 JSON 对象**，不要解释、不要代码块、不要任何别的话：
{"important": [1, 2], "resolved": [3], "insight": "一句我觉得", "witness": [6]}

规则：
· 编号就是上面那些 #1、#2 里的数字，数组里只放纯数字：不要带 #、不要加引号。
· 没有就留空数组 / 空字符串，别硬凑，更别编编号。
· insight 只在今天真有一句话想记下来时才写，一句到两句，第一人称。`;

interface Ref {
  n: number;
  id: string;
}

/**
 * 把模型回的编号（`6` / `"6"` / `"#6"`，或老格式的 8 位十六进制）翻成真 id，
 * 再用白名单校验。改之前只认 8 位十六进制 —— 模型按提示词回 `[6]`，永远匹配不上。
 */
export function resolveRefs(list: unknown, index: Ref[], allow: Set<string>, max: number): string[] {
  const byNumber = new Map<number, string>(index.map((i) => [i.n, i.id] as [number, string]));
  return (Array.isArray(list) ? list : [])
    .map((x) => {
      if (typeof x === 'number' && Number.isFinite(x)) return byNumber.get(Math.trunc(x)) ?? '';
      if (typeof x === 'string') {
        const s = x.trim().replace(/^#\s*/, '');
        if (/^\d+$/.test(s)) return byNumber.get(Number(s)) ?? '';
        if (/^[0-9a-f]{8}$/i.test(s)) return s.toLowerCase();
      }
      return '';
    })
    .map((id) => (id ? id.slice(0, 8) : ''))
    .filter((id) => id.length === 8 && allow.has(id))
    .slice(0, max);
}

async function runEveningReview(today: string): Promise<void> {
  const fresh = await many<{ id: string; content: string }>(
    `select id::text, left(content, 160) as content
       from memory_items
      where state = 'active' and (event_time at time zone 'Asia/Shanghai')::date = $1::date
      order by importance desc limit 12`,
    [today],
  ).catch(() => []);

  const stale = await many<{ id: string; content: string }>(
    `select id::text, left(content, 120) as content
       from memory_items
      where state = 'active' and resolved_at is null and importance >= 0.4
        and coalesce(last_recalled_at, ingested_at) < now() - interval '7 days'
      order by importance desc limit 8`,
  ).catch(() => []);

  if (fresh.length === 0 && stale.length === 0) return;

  /*
   * 候选池。**按"已经见证过几天"排**，最接近立住的排前面。
   *
   * 踩过的坑：原来是按 created_at desc limit 5 —— 每晚都只有最新 5 条能给到模型，
   * 一条候选要凑够 3 个不同日期，就必须连着三晚都落在前 5 里，几乎不可能。
   * 结果 136 条候选里只有 1 条立住（11-22 那条）。
   */
  const pending = await many<{ id: string; content: string; witness_count: number }>(
    `select id::text, left(content, 120) as content,
            jsonb_array_length(witness_days) as witness_count
       from insights where status = 'candidate'
      order by witness_count desc, last_witnessed_at desc nulls last, created_at desc
      limit 5`,
  ).catch(() => []);

  const parts: string[] = [];

  /*
   * 用**编号**（#1、#2…）而不是十六进制 id。
   *
   * 实测：给它 8 位十六进制，它写散文时会**编一个不存在的**（试了三次，
   * 三次都编），白名单一拦就全落空。小整数它认得准。
   */
  const index: { n: number; id: string }[] = [];
  const numbered = (rows: { id: string; content: string }[], label: string): string => {
    const lines = rows.map((r) => {
      const n = index.length + 1;
      index.push({ n, id: r.id });
      return `#${n}｜${r.content}`;
    });
    return `【${label}】\n${lines.join('\n')}`;
  };

  if (fresh.length) parts.push(numbered(fresh, '今天新记下的'));
  if (stale.length) parts.push(numbered(stale, '还没结案、放了很久的'));

  const insightStart = index.length;
  if (pending.length) {
    const lines = pending.map((r, i) => {
      const n = insightStart + i + 1;
      index.push({ n, id: r.id });
      return `#${n}｜见证 ${r.witness_count}/3｜${r.content}`;
    });
    parts.push(`【我以前写过、还没立住的"我觉得"】\n${lines.join('\n')}`);
  }

  /*
   * 这里**不走工具调用**。
   *
   * 实测：同一批候选喂进去，工具调用稳定返回空（0 个 call、content 也是空），
   * 换成短样例又能调通 —— 长中文清单上这条路不可靠。
   * 改成"只输出 JSON"，我们自己解析、自己落库，稳得多。
   */
  let parsed: { important?: string[]; resolved?: string[]; insight?: string; witness?: string[] } = {};
  try {
    parsed = await chatJson<typeof parsed>(
      [
        { role: 'system', content: REVIEW_SYSTEM },
        { role: 'user', content: parts.join('\n\n') },
      ],
      { endpoint: 'chat', temperature: 0.4, maxTokens: 4000, label: 'nightly-review' },
    );
  } catch (err) {
    /*
     * 兜底：它有时无视 JSON 要求，写一段散文，但里面会带编号（比如 "**50e405b9** —— …"）。
     * 这种情况按"最要紧的一条"处理，总比整晚白跑好。
     */
    const raw = String((err as Error)?.message ?? '');
    const ids = [...raw.matchAll(/\b([0-9a-f]{8})\b/g)].map((m) => m[1]!.toLowerCase());
    // 白名单在下面统一校验，这里先把认出来的都带上
    if (ids.length > 0) {
      log.info('凌晨复盘：没给 JSON，从回答里认出了编号', { ids: ids.slice(0, 3) });
      parsed = { important: ids };
    } else {
      log.warn('凌晨复盘解析失败', errFields(err));
      return;
    }
  }

  /*
   * 白名单：只认我摆给它的那些编号。
   *
   * 踩过的坑：它写散文时会**编一个不存在的编号**（实测给了 f5b115c8，
   * 库里根本没有这条），于是 update 影响 0 行，日志却说"标了 1 条"。
   * 所以解析出来的编号必须先在候选里查到，否则丢掉。
   *
   * 另一坑（2026-11-16 修）：提示词早就改成给 `#1、#2…` 这种小整数了，
   * 但这里还在按 8 位十六进制校验 —— 模型老老实实回 `[6]`，全被过滤掉，
   * 于是「他想明白的事」永远是"见证 0/3"，凌晨复盘的 标要紧/结案 也永远是 0。
   * 现在先用 index 把编号翻回真 id，再走白名单。
   */
  const allowedIds = new Set([...fresh, ...stale].map((r) => r.id.slice(0, 8)));
  const allowedInsights = new Set(pending.map((r) => r.id.slice(0, 8)));

  const important = resolveRefs(parsed.important, index, allowedIds, 4);
  const resolved = resolveRefs(parsed.resolved, index, allowedIds, 4);
  const witness = resolveRefs(parsed.witness, index, allowedInsights, 3);
  const insight = typeof parsed.insight === 'string' ? parsed.insight.trim() : '';

  if (important.length + resolved.length + witness.length === 0 && !insight) {
    log.info('凌晨复盘：他没动');
    return;
  }

  const { query } = await import('../db/pool.js');
  for (const id8 of important) {
    await query(
      `update memory_items
          set activation_count = activation_count + 1, last_recalled_at = now(), updated_at = now()
        where id::text like $1`,
      [`${id8}%`],
    ).catch(() => undefined);
  }
  for (const id8 of resolved) {
    await query(`update memory_items set resolved_at = now(), updated_at = now() where id::text like $1`, [
      `${id8}%`,
    ]).catch(() => undefined);
  }
  if (insight.length >= 6) {
    const { writeInsight } = await import('./insights.js');
    await writeInsight(insight).catch(() => undefined);
  }
  if (witness.length > 0) {
    const { witnessInsight } = await import('./insights.js');
    for (const id8 of witness) {
      const row = await one<{ id: string }>(`select id::text from insights where id::text like $1 limit 1`, [
        `${id8}%`,
      ]).catch(() => null);
      if (row) await witnessInsight(row.id).catch(() => undefined);
    }
  }

  log.info('凌晨复盘：他动了', {
    标要紧: important.length,
    结案: resolved.length,
    新想法: insight ? 1 : 0,
    见证: witness.length,
  });
}
