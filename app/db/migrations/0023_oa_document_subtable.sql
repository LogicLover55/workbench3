-- 2026-12-22：OA 表单子表落库（T0 形式发票一票多明细行逐行配对，F-374 四次修订 / 方案 B）
--   快照 data/oa/oa_form.json 的 forms[fdId].tables 里已有子表（如 补助明细表），此前从不落库，
--   匹配逻辑读不到。这里建 v3_oa_document_subtable 按「单据 + 表名 + 行号」存整行 JSON（键为 OA 表头名），
--   供发票匹配逐行比对、详情/后续功能查询。来源与 oa_form.json 保持一致（source='oa_form'）。
-- 迁移守卫只允许 v3_ 前缀对象。
CREATE TABLE IF NOT EXISTS v3_oa_document_subtable (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  oa_id       INTEGER NOT NULL,
  fd_id       TEXT,
  table_name  TEXT NOT NULL,
  row_no      INTEGER NOT NULL,
  row_json    TEXT NOT NULL,
  fetched_at  TEXT,
  source      TEXT NOT NULL DEFAULT 'oa_form',
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT,
  UNIQUE (oa_id, table_name, row_no)
);

CREATE INDEX IF NOT EXISTS v3_oa_document_subtable_oa ON v3_oa_document_subtable(oa_id, table_name);
