-- ============================================================================
-- OpenCNS v2 — 0020_recall_count_and_dates
-- ============================================================================
-- 两件事（2026-12-10 林遇提的）：
--
-- 1) 「想起次数」一直是 0。
--    召回时走的是 touch_exposure()，它只加 exposure_count，
--    而界面上显示的、以及老代码维护的是 recall_count ——
--    于是"他明明提过好几次"的记忆，想起次数还写着 0。
--    唤醒和检索都属于"被想起一次"，两个计数应当同步走。
--
-- 2) 有些记忆没有日期。
--    老数据（导入的、早期的）event_time 是 null，而他被递过去时只看到"没有日期"，
--    就当成"最近的事"反复提。
--    这里把没有日期的补上录入时间（精度记 day），至少不会让"没有日期"变成"刚刚"。
-- ============================================================================

-- 1) 召回也算想起一次
create or replace function touch_exposure(
  p_id              uuid,
  p_base_cooldown_h int default 6
) returns void language sql as $$
  update memory_items
     set exposure_count = exposure_count + 1,
         recall_count   = recall_count + 1,
         cooldown_until = now() + make_interval(
           hours => least(72, p_base_cooldown_h * (1 + exposure_count))
         ),
         updated_at     = now()
   where id = p_id;
$$;

-- 2) 没有日期的，用录入时间补上（精度标成 day，表示只知道大概哪天）
update memory_items
   set event_time = ingested_at,
       event_time_precision = 'day',
       updated_at = now()
 where event_time is null
   and ingested_at is not null;

insert into schema_migrations (version) values ('0020_recall_count_and_dates')
on conflict (version) do nothing;
