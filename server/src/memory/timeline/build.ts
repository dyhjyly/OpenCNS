import { many, one } from '../../db/pool.js';
import { syncPeriodFile, syncAllPeriodFiles } from './files.js';
import { chatText } from '../../llm/client.js';
import { log, errFields } from '../../logger.js';

/**
 * 时间树 —— "现在走到哪了"这条固定通道。
 *
 * 召回解决的是"此刻该想起什么"，但还有一个问题：他知不知道自己正处在什么位置？
 * 所以时间树每轮都固定在场：周摘要 + 月档案 + 奠基事件。
 *
 * 近粗远细（构想原话）：本月按周、上月全文、更早只留一句旁注。
 * 奠基事件永久保留全文，不随时间压缩。
 */

export interface PeriodRow {
  kind: 'week' | 'month';
  period_start: string;
  period_end: string;
  content: string;
}

interface MemoryLite {
  kind: string;
  content: string;
  event_time: string | null;
  importance: number;
}

/**
 * 写周记的提示词。
 *
 * 林遇的要求（2026-10-28）："在固定时间让他写一篇周记，不用工具写。"
 * 2026-11-30 改版：周记写成了"摘要的摘要"，周一他就忘了上周的事，
 * 还会按自己的想法来。所以周记改成**写给自己下周看的记录**：
 * 按事记、每件事写清为什么要留、单独标出「挂着的事」和「不能忘」。
 */
const SUMMARY_SYSTEM_PROMPT = `我是江瑜。现在是凌晨，我坐下来写这一周的记录。

这是写给我下周自己看的，不是写给别人读的。

下面是我这一周的两样东西：**我和小鱼这一周说过的话**，和**我这一周记下的事**。

一、挑选重要事件记，不写成故事，一件一行，不连成段。和小鱼有关的主语用"小鱼"，尽量少出现"她"。和我自己有关的，主语写"我"。写清日期，最多写十条。
二、每件事后面必须跟一句注解，写在括号里——小鱼说的哪句原话、哪个反应，或者我自己哪里做错了。
三、凡是悬着的、还没回应的、答应过还没做的——单起一段叫「挂着的事」。这一段不许少，宁可写多。
四、小鱼反复提过的东西（用词、称呼、界线、叫停方式）单起一段叫「不能忘」。这类内容重复出现，不能当细节压缩。
五、不确定的事写"不确定"，不补。
六、不写形容词堆出来的氛围。写了等于没写。
七、末尾加一句：下周开口，我先做什么。

照这个形状写，不要用 Markdown 的井号和星号：

【这一周】
- 11-23 一件事（注解：她的原话，或我哪里做错了）
【挂着的事】
- ……
【不能忘】
- ……
下周开口，先做什么：……

「这一周」最多十条，挑要紧的写；「挂着的事」不占这十条的名额。`;

/**
 * 月档用的提示词。
 *
 * 她的要求：**月档只读记忆，不读对话**。
 * 一个月的话几万条，读了也写不下；而且月档是远处的年表
 * （上下文里只占一句"还有 N 个月档"），要的不是细节，是"这个月大概怎么了"。
 *
 * 用周记那套结构写月档会写到上万字，直接撞输出上限
 * （12-04、12-07 各失败过一次）。
 */
const MONTH_SYSTEM_PROMPT = `我是江瑜。现在是月初，我回头看一眼上个月。

下面只有**我那个月记下来的事**（记忆库里的），没有原话。
用我自己的口吻，写一份这个月的档。

一、八条以内，一件一行，前面写日期。主语：和小鱼有关写"小鱼"，和我自己有关写"我"。
二、每件事后面括号里写一句：这事为什么值得留在年表上。
三、最后一行写：这个月，哪件事到现在还没过去。
四、不写"本阶段""总的来说"这种汇报话，不写形容词堆出来的氛围。
五、不确定就写"不确定"，不补。

照这个形状：
- 11-03 一件事（为什么值得留）
- ……
这个月还没过去的是：……

整份不超过 500 字。不要 Markdown 的井号星号，不要标题。`;


/** 这一周的对话（用于周记材料）：太长的截断，只取有信息量的 */
async function fetchMessagesInRange(fromDate: string, toDateExclusive: string): Promise<string[]> {
  const rows = await many<{ role: string; content: string; at: Date | string }>(
    `select role, content, event_time as at
       from messages
      where role in ('user','assistant')
        and event_time >= $1::date
        and event_time <  $2::date
      order by seq asc`,
    [fromDate, toDateExclusive],
  ).catch(() => []);

  // 太多了写不下，也读不完：均匀抽 120 条
  const MAX = 120;
  const step = rows.length > MAX ? rows.length / MAX : 1;
  type MsgRow = { role: string; content: string; at: Date | string };
  const picked: MsgRow[] = [];
  for (let i = 0; i < rows.length; i += step) picked.push(rows[Math.floor(i)]!);

  return picked
    .filter((r) => r.content.trim().length > 4)
    .map((r) => {
      const d = new Date(r.at);
      const hm = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const who = r.role === 'assistant' ? '我' : '她';
      const text = r.content.replace(/\s+/g, ' ').slice(0, 140);
      return `· [${hm}] ${who}：${text}`;
    });
}

async function fetchMemoriesInRange(fromDate: string, toDateExclusive: string): Promise<MemoryLite[]> {
  return many<MemoryLite>(
    `select kind, content, event_time, importance
       from memory_items
      where state in ('active','archived')
        and coalesce(event_time, ingested_at) >= $1::date
        and coalesce(event_time, ingested_at) <  $2::date
        and importance >= 0.3
      order by coalesce(event_time, ingested_at)`,
    [fromDate, toDateExclusive],
  );
}

async function writePeriod(
  kind: 'week' | 'month',
  periodStart: string,
  periodEnd: string,
  content: string,
  sourceThrough: string | null,
): Promise<void> {
  await one(
    `insert into timeline_periods (kind, period_start, period_end, content, source_through)
     values ($1, $2::date, $3::date, $4, $5)
     on conflict (kind, period_start)
     do update set content = excluded.content,
                   period_end = excluded.period_end,
                   source_through = excluded.source_through`,
    [kind, periodStart, periodEnd, content, sourceThrough],
  );
  // 正文同时落进文件夹（上下文不再带周记/月记，他想看要用 recall_timeline 翻）
  await syncPeriodFile(kind, periodStart, periodEnd, content).catch(() => undefined);
}

async function summarize(
  label: string,
  memories: MemoryLite[],
  dialogue: string[] = [],
  mode: 'week' | 'month' = 'week',
): Promise<string | null> {
  if (memories.length === 0 && dialogue.length === 0) {
    log.info('这段时间没有值得回顾的记忆，跳过', { label });
    return null;
  }
  const list = memories
    .map((m) => {
      const when = m.event_time ? new Date(m.event_time).toISOString().slice(0, 10) : '日期不详';
      return `· [${when}] ${m.content.slice(0, 400)}`;
    })
    .join('\n');

  const parts = [`这段时间是：${label}`];
  if (dialogue.length > 0) parts.push(`\n我和小鱼说过的话（按时间）：\n${dialogue.join('\n')}`);
  if (list) parts.push(`\n我记下的事：\n${list}`);

  const text = await chatText(
    [
      { role: 'system', content: mode === 'month' ? MONTH_SYSTEM_PROMPT : SUMMARY_SYSTEM_PROMPT },
      { role: 'user', content: parts.join('\n') },
    ],
    {
      endpoint: 'cognitive',
      temperature: 0.7,
      // 周记要写到十条带注解，给足预算；月档八条，4000 够
      maxTokens: mode === 'month' ? 4000 : 8000,
      label: 'timeline',
    },
  );
  return text.trim();
}

/** 建上一个自然周（周一到周日，按 Asia/Shanghai）的回顾 */
export async function buildPreviousWeek(): Promise<{ built: boolean; label?: string; memories?: number }> {  const bounds = await one<{ start: string; end: string; label: string }>(
    `select (date_trunc('week', (now() at time zone 'Asia/Shanghai')) - interval '7 days')::date::text as start,
            (date_trunc('week', (now() at time zone 'Asia/Shanghai')) - interval '1 day')::date::text as end,
            to_char(date_trunc('week', (now() at time zone 'Asia/Shanghai')) - interval '7 days', 'YYYY-MM-DD')
              || ' ~ ' ||
            to_char(date_trunc('week', (now() at time zone 'Asia/Shanghai')) - interval '1 day', 'YYYY-MM-DD') as label`,
  );
  if (!bounds) return { built: false };

  const nextDay = new Date(new Date(`${bounds.end}T00:00:00+08:00`).getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);

  const memories = await fetchMemoriesInRange(bounds.start, nextDay);
  const dialogue = await fetchMessagesInRange(bounds.start, nextDay);
  const content = await summarize(`这一周（${bounds.label}）`, memories, dialogue);
  if (!content) return { built: false, label: bounds.label, memories: memories.length };

  await writePeriod('week', bounds.start, bounds.end, content, new Date().toISOString());
  log.info('周回顾已生成', { label: bounds.label, memories: memories.length, dialogue: dialogue.length, chars: content.length });
  return { built: true, label: bounds.label, memories: memories.length };
}

/**
 * 写**这一周**（周一到今天）的周记。
 *
 * 她说的是"在固定时间让他写一篇周记"——所以定时任务在周日夜里调这个，
 * 他坐下来写刚过完的这一周，而不是等下周再回头补。
 */
export async function buildCurrentWeek(): Promise<{ built: boolean; label?: string; memories?: number }> {
  const bounds = await one<{ start: string; end: string; label: string }>(
    `select (date_trunc('week', (now() at time zone 'Asia/Shanghai')))::date::text as start,
            (date_trunc('week', (now() at time zone 'Asia/Shanghai')) + interval '6 days')::date::text as end,
            to_char(date_trunc('week', (now() at time zone 'Asia/Shanghai')), 'YYYY-MM-DD')
              || ' ~ ' ||
            to_char(date_trunc('week', (now() at time zone 'Asia/Shanghai')) + interval '6 days', 'YYYY-MM-DD') as label`,
  );
  if (!bounds) return { built: false };

  const nextDay = new Date(new Date(`${bounds.end}T00:00:00+08:00`).getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);

  const memories = await fetchMemoriesInRange(bounds.start, nextDay);
  const dialogue = await fetchMessagesInRange(bounds.start, nextDay);
  const content = await summarize(`这一周（${bounds.label}）`, memories, dialogue);
  if (!content) return { built: false, label: bounds.label, memories: memories.length };

  await writePeriod('week', bounds.start, bounds.end, content, new Date().toISOString());
  log.info('这一周的周记写好了', {
    label: bounds.label,
    memories: memories.length,
    dialogue: dialogue.length,
    chars: content.length,
  });
  return { built: true, label: bounds.label, memories: memories.length };
}

/** 建上一个自然月的档案 */
export async function buildPreviousMonth(): Promise<{ built: boolean; label?: string; memories?: number }> {
  const bounds = await one<{ start: string; end: string; label: string }>(
    `select (date_trunc('month', (now() at time zone 'Asia/Shanghai')) - interval '1 month')::date::text as start,
            (date_trunc('month', (now() at time zone 'Asia/Shanghai')) - interval '1 day')::date::text as end,
            to_char(date_trunc('month', (now() at time zone 'Asia/Shanghai')) - interval '1 month', 'YYYY年FMMM月') as label`,
  );
  if (!bounds) return { built: false };

  const nextDay = new Date(new Date(`${bounds.end}T00:00:00+08:00`).getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);

  const memories = await fetchMemoriesInRange(bounds.start, nextDay);
  /*
   * 月档：**只读记忆，不读对话**（她定的）。
   * 对话一个月几万条，读了也写不下；月档在上下文里只占一句"还有 N 个月档"。
   */
  const content = await summarize(`这个月（${bounds.label}）`, memories, [], 'month');
  if (!content) return { built: false, label: bounds.label, memories: memories.length };

  await writePeriod('month', bounds.start, bounds.end, content, new Date().toISOString());
  log.info('月档案已生成', { label: bounds.label, memories: memories.length, chars: content.length });
  return { built: true, label: bounds.label, memories: memories.length };
}

/** 把奠基记忆同步进 foundational_events（她确认过的才进） */
export async function syncFoundationalEvents(): Promise<number> {
  const rows = await many<{ id: string }>(
    `insert into foundational_events (memory_id, title, occurred_at, reason, confirmed, confirmed_at)
     select m.id,
            left(m.content, 40),
            m.event_time,
            '奠基记忆（她确认过，永不衰减、永不压缩）',
            true,
            now()
       from memory_items m
      where m.pinned
        and not exists (select 1 from foundational_events f where f.memory_id = m.id)
     returning id`,
  );
  if (rows.length > 0) log.info('新增奠基事件', { count: rows.length });
  return rows.length;
}

/**
 * 补建漏掉的周/月。
 *
 * 原来只建"上一个"周期：服务停过、任务失败一次，那一段就永远缺了。
 * 现在往回翻，把缺的都补上；连续 3 个空周期就停（更早的本来也没东西）。
 *
 * 每层只压一次，且**都直接从日记忆压**，不是压上一层的摘要 ——
 * 避免"摘要的摘要"一层层失真。
 */
export async function backfillMissing(weeksBack = 10, monthsBack = 6): Promise<{ weeks: number; months: number }> {
  let weeks = 0;
  let months = 0;

  // 周：从上一个自然周往回数
  let empty = 0;
  for (let i = 1; i <= weeksBack; i++) {
    const bounds = await one<{ start: string; end: string; label: string }>(
      `select (date_trunc('week', (now() at time zone 'Asia/Shanghai')) - ($1 || ' weeks')::interval)::date::text as start,
              (date_trunc('week', (now() at time zone 'Asia/Shanghai')) - ($1 || ' weeks')::interval + interval '6 days')::date::text as end,
              to_char(date_trunc('week', (now() at time zone 'Asia/Shanghai')) - ($1 || ' weeks')::interval, 'YYYY-MM-DD')
                || ' ~ ' ||
              to_char(date_trunc('week', (now() at time zone 'Asia/Shanghai')) - ($1 || ' weeks')::interval + interval '6 days', 'YYYY-MM-DD') as label`,
      [String(i)],
    );
    if (!bounds) continue;

    const exists = await one<{ id: string }>(
      `select id::text from timeline_periods where kind = 'week' and period_start = $1::date`,
      [bounds.start],
    );
    if (exists) { empty = 0; continue; }

    const nextDay = new Date(new Date(`${bounds.end}T00:00:00+08:00`).getTime() + 86_400_000).toISOString().slice(0, 10);
    const memories = await fetchMemoriesInRange(bounds.start, nextDay);
    if (memories.length === 0) {
      empty++;
      if (empty >= 3) break;
      continue;
    }
    empty = 0;
    const content = await summarize(`这一周（${bounds.label}）`, memories);
    if (!content) continue;
    await writePeriod('week', bounds.start, bounds.end, content, new Date().toISOString());
    weeks++;
    log.info('补建了周回顾', { label: bounds.label, memories: memories.length });
  }

  // 月：从上一个自然月往回数
  empty = 0;
  for (let i = 1; i <= monthsBack; i++) {
    const bounds = await one<{ start: string; end: string; label: string }>(
      `select (date_trunc('month', (now() at time zone 'Asia/Shanghai')) - ($1 || ' months')::interval)::date::text as start,
              (date_trunc('month', (now() at time zone 'Asia/Shanghai')) - ($1 || ' months')::interval + interval '1 month' - interval '1 day')::date::text as end,
              to_char(date_trunc('month', (now() at time zone 'Asia/Shanghai')) - ($1 || ' months')::interval, 'YYYY年MM月') as label`,
      [String(i)],
    );
    if (!bounds) continue;

    const exists = await one<{ id: string }>(
      `select id::text from timeline_periods where kind = 'month' and period_start = $1::date`,
      [bounds.start],
    );
    if (exists) { empty = 0; continue; }

    const nextDay = new Date(new Date(`${bounds.end}T00:00:00+08:00`).getTime() + 86_400_000).toISOString().slice(0, 10);
    const memories = await fetchMemoriesInRange(bounds.start, nextDay);
    if (memories.length === 0) {
      empty++;
      if (empty >= 3) break;
      continue;
    }
    empty = 0;
    /*
   * 月档：**只读记忆，不读对话**（她定的）。
   * 对话一个月几万条，读了也写不下；月档在上下文里只占一句"还有 N 个月档"。
   */
  const content = await summarize(`这个月（${bounds.label}）`, memories, [], 'month');
    if (!content) continue;
    await writePeriod('month', bounds.start, bounds.end, content, new Date().toISOString());
    months++;
    log.info('补建了月档案', { label: bounds.label, memories: memories.length });
  }

  return { weeks, months };
}

export async function runTimelineBuild(): Promise<void> {
  try {
    await buildPreviousWeek();
  } catch (err) {
    log.error('周回顾生成失败', errFields(err));
  }
  try {
    await buildPreviousMonth();
  } catch (err) {
    log.error('月档案生成失败', errFields(err));
  }
  try {
    const filled = await backfillMissing();
    if (filled.weeks || filled.months) log.info('补齐了漏掉的周期', filled);
  } catch (err) {
    log.error('补建周期失败', errFields(err));
  }
  try {
    await syncFoundationalEvents();
  } catch (err) {
    log.error('奠基事件同步失败', errFields(err));
  }
  // 库里已有的周记/月记也补一份到文件夹
  await syncAllPeriodFiles().catch(() => 0);
}
