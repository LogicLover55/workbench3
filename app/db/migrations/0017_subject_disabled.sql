-- 0017：科目启用/禁用（2026-12-11，用户要求）
-- 用途：设置页把用不到的科目停用，凭证「选科目」面板不再列出，减少误选。
-- 边界：只影响 3.0 前端的候选列表；不改 ncc_ref 缓存、不影响写入 NCC（已用该科目的草稿照常可写）。
-- 粒度：按账簿（科目 PK 不跨账簿通用，禁用清单同理）。
CREATE TABLE IF NOT EXISTS v3_subject_disabled (
  book        TEXT NOT NULL,
  code        TEXT NOT NULL,
  disabled_at TEXT NOT NULL,
  note        TEXT,
  PRIMARY KEY (book, code)
);
