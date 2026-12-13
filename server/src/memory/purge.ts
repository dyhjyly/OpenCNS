import { many, one, query } from '../db/pool.js';
import { log } from '../logger.js';

/**
 * 真删除（她 2026-12-13 选的 B 方案）。
 *
 * 剪枝（pruned）只是"不再被检索到"，数据还在库里。
 * 时间久、从没被想起、也没被钉住的，就是噪音 —— 但**不自动删**，
 * 先列成待删清单，她在审核页逐条确认了才真的删。
 *
 * 三条硬条件（缺一不删）：
 *   1. 已经剪枝（state='pruned'）超过 90 天
 *   2. 从没被想起过（recall_count = 0）
 *   3. 没被钉住（pinned = false）
 *
 * 删之前把内容整条存进 memory_purges.snapshot —— 删错了还能从那里捞回来。
 */

const PURGE_AFTER_DAYS = 90;

export interface PurgeCandidate {
  id: string;
  memoryId: string;
  content: string;
  kind: string;
  importance: number;
  ingestedAt: string | null;
  createdAt: string;
}

/** 扫一遍，把够条件的列进待删（幂等，已列过的不会重复） */
export async function collectPurgeCandidates(): Promise<number> {
  const rows = await many<{ id: string }>(
    `insert into memory_purges (memory_id, snapshot, reason)
     select m.id,
            jsonb_build_object(
              'content', m.content,
              'kind', m.kind,
              'importance', m.importance,
              'ingested_at', m.ingested_at,
              'event_time', m.event_time,
              'state', m.state,
              'provenance', m.provenance
            ),
            '剪枝超过 ' || $1 || ' 天且从没被想起'
       from memory_items m
      where m.state = 'pruned'
        and m.recall_count = 0
        and m.pinned = false
        and m.importance < 0.6
        and coalesce(m.resolved_at, m.ingested_at) < now() - make_interval(days => $1::int)
        and not exists (
          select 1 from memory_purges p where p.memory_id = m.id and p.status = 'pending'
        )
     returning id`,
    [PURGE_AFTER_DAYS],
  );
  if (rows.length > 0) log.info('列进待删清单', { count: rows.length });
  return rows.length;
}

export async function listPurgeCandidates(limit = 60): Promise<PurgeCandidate[]> {
  const rows = await many<{
    id: string;
    memory_id: string;
    content: string;
    kind: string;
    importance: number;
    ingested_at: string | null;
    created_at: string;
  }>(
    `select p.id::text as id,
            p.memory_id::text as memory_id,
            coalesce(p.snapshot->>'content','') as content,
            coalesce(p.snapshot->>'kind','') as kind,
            coalesce((p.snapshot->>'importance')::numeric, 0)::float8 as importance,
            p.snapshot->>'ingested_at' as ingested_at,
            p.created_at::text as created_at
       from memory_purges p
      where p.status = 'pending'
      order by p.created_at desc
      limit $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id,
    memoryId: r.memory_id,
    content: r.content,
    kind: r.kind,
    importance: r.importance,
    ingestedAt: r.ingested_at,
    createdAt: r.created_at,
  }));
}

export async function pendingPurgeCount(): Promise<number> {
  const row = await one<{ n: string }>(`select count(*)::text as n from memory_purges where status = 'pending'`);
  return Number(row?.n ?? 0);
}

/** 她确认删了 → 真删记忆本体（快照留在 memory_purges 里） */
export async function approvePurge(purgeId: string): Promise<{ ok: boolean; deleted?: boolean }> {
  const row = await one<{ memory_id: string }>(
    `select memory_id::text as memory_id from memory_purges where id = $1::uuid and status = 'pending'`,
    [purgeId],
  );
  if (!row) return { ok: false };

  const gone = await query(`delete from memory_items where id = $1::uuid`, [row.memory_id]).catch(() => null);
  await query(`update memory_purges set status = 'approved', decided_at = now() where id = $1::uuid`, [purgeId]);
  log.info('真删了一条记忆', { memoryId: row.memory_id.slice(0, 8) });
  return { ok: true, deleted: (gone?.rowCount ?? 0) > 0 };
}

/** 她觉得该留着 → 标记 kept（顺带把它从剪枝里捞回来，别再被列一次） */
export async function keepPurge(purgeId: string): Promise<{ ok: boolean }> {
  const row = await one<{ memory_id: string }>(
    `select memory_id::text as memory_id from memory_purges where id = $1::uuid and status = 'pending'`,
    [purgeId],
  );
  if (!row) return { ok: false };

  await query(`update memory_purges set status = 'kept', decided_at = now() where id = $1::uuid`, [purgeId]);
  await query(
    `update memory_items set state = 'archived', updated_at = now() where id = $1::uuid and state = 'pruned'`,
    [row.memory_id],
  ).catch(() => undefined);
  return { ok: true };
}
