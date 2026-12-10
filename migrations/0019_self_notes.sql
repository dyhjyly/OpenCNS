-- ============================================================================
-- OpenCNS v2 — 0019_self_notes
-- ============================================================================
-- 凌晨写东西的改版（2026-11-30 林遇定的）：
--   · 「每晚一篇日记」取消 —— 日记写成了总结，占着"最近经历"的位置，
--     而且第二天他并不真的回去读；前端「他写的日记」那一块也撤了。
--   · 改成每天凌晨写一张**给自己的纸条**，下一次醒来时递给他，递过就作废。
--
-- 为什么不复用 notes 表：notes 是"她"能看到的提醒 / 待办（醒来房间里会列出来），
-- 纸条是只给他、只递一次的便签。混在一起会出现"她看见他写给自己的话"这种事。
-- 也不放 memory_items：纸条不是记忆，不该参与相似度竞争、不该被召回。

create table if not exists self_notes (
  id           uuid primary key default gen_random_uuid(),
  content      text not null,
  -- 写这张纸条时的那一天（Asia/Shanghai 的日期），方便以后回头查
  for_date     date not null,
  status       text not null default 'open' check (status in ('open', 'delivered', 'dropped')),
  delivered_at timestamptz,
  created_at   timestamptz not null default now()
);

-- 醒来时只取最新一张 open 的
create index if not exists self_notes_open_idx on self_notes (status, created_at desc);
