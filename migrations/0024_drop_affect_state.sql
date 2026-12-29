-- 心境状态机（affect/engine + store）已整个移除；这张表不再有任何读者和写者。
drop table if exists affect_state;
