-- ============================================================================
-- OpenCNS v2 — 0022_recall_vs_exposure
-- ============================================================================
-- 把"被想起"和"被摆出来"分开（2026-12-13 林遇指出的问题）。
--
-- 之前 0020 让 touch_exposure 同时加 recall_count，
-- 于是门铃上闪一下的 top3 全被算成"他想起了这件事"——
-- 包括那些根本不相关的。这不是他记得，是系统念给他听的。
--
-- 现在：
--   exposure_count  门铃摆出来（影响冷却，不算想起，不影响鲜活度）
--   recall_count    他真的用 recall_memory 把原文翻出来（算想起，刷新 last_recalled_at）
--   activation_count 只有 mark_important / 她审核收下（这条要紧）
-- ============================================================================

create or replace function touch_exposure(
  p_id              uuid,
  p_base_cooldown_h int default 6
) returns void language sql as $$
  update memory_items
     set exposure_count = exposure_count + 1,
         cooldown_until = now() + make_interval(
           hours => least(72, p_base_cooldown_h * (1 + exposure_count))
         ),
         updated_at     = now()
   where id = p_id;
$$;

create or replace function touch_recall(p_id uuid) returns void language sql as $$
  update memory_items
     set recall_count     = recall_count + 1,
         last_recalled_at = now(),
         updated_at       = now()
   where id = p_id;
$$;

-- 历史数据没法区分"真翻过"和"只是被念过"，所以不清零、不重算，
-- 只保证从今天起两个数各自准确。

insert into schema_migrations (version) values ('0022_recall_vs_exposure')
on conflict (version) do nothing;
