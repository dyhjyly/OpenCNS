-- ============================================================================
-- OpenCNS v2 — 0021_affect_state
-- ============================================================================
-- 情绪状态（移植自 suki052/unspoken-heart 的 affect-desire-engine，MIT）。
--
-- 和 drives（12 维欲望）是两层，不合并：
--   情绪 = 小时级快变量，他自己在回复末尾报一句，服务器结算
--   欲望 = 天级慢变量，仍然由 drive-signals 推断
--
-- 状态整个存 jsonb：情绪词表以后可能加，不想每次改表。
-- 单用户系统，只有一行。
-- ============================================================================

create table if not exists affect_state (
  id         text primary key,
  state      jsonb not null,
  updated_at timestamptz not null default now()
);

insert into schema_migrations (version) values ('0021_affect_state')
on conflict (version) do nothing;
