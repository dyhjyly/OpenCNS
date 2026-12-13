-- ============================================================================
-- OpenCNS v2 — 0023_memory_purges
-- ============================================================================
-- 真删除的待审清单（2026-12-13 林遇选的 B 方案）。
--
-- 剪枝只是"不再被检索到"，数据还在。时间久、从没被想起、也没被钉住的，
-- 会先列到这里，她逐条确认才真删。
-- snapshot 存整条内容 —— 删错了还能从这张表捞回来。
-- ============================================================================

create table if not exists memory_purges (
  id         uuid primary key default gen_random_uuid(),
  memory_id  uuid not null,
  snapshot   jsonb not null,
  reason     text not null,
  status     text not null default 'pending' check (status in ('pending', 'approved', 'kept')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);

-- 同一条记忆同时只能有一条待审记录
create unique index if not exists memory_purges_pending_uniq
  on memory_purges (memory_id) where status = 'pending';

create index if not exists memory_purges_status_idx on memory_purges (status, created_at desc);

insert into schema_migrations (version) values ('0023_memory_purges')
on conflict (version) do nothing;
