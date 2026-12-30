-- 2026-12-06：待发转账单据化批次（P10 §2.4）
-- 独立于 P3 只读移植层的 transfer_batch/transfer_batch_item（2.1 遗留表，候选体系认 id，
-- 本次聚合层的材料用 docKey+rowIndex 标识，两套体系不通，所以新开一套 v3_ 前缀的批次表，
-- 不碰、不复用、不迁移旧表结构。CSV 生成格式、fill.js 调用方式与旧批次完全一致（两边共用
-- 同一个 <本地路径>，它只认 CSV 列，不关心数据来源）。
--
-- 设计要点：
--   1. 批次行用 (doc_key, row_index) 记录来源，不是 candidate_id；amount_cents 允许与聚合层
--      当时的金额不同（人工在前端改过金额）。
--   2. UNIQUE(doc_key, row_index, amount_cents) 防重复发起（和 2.1 旧批次表没有这层保护不同，
--      这里按委托付款 v3_entrust_draft 的既有模式补上）。
--   3. 不另起字段记录 project_label/kind 等——这些字段展示用，发起时从聚合层当次请求里带来，
--      写入时原样落 detail_json，查询层需要再解析，不强行拆列（聚合层字段形状可能继续演进）。

CREATE TABLE IF NOT EXISTS v3_transfer_doc_batch (
  id            INTEGER PRIMARY KEY,
  csv_path      TEXT    NOT NULL,
  total_cents   INTEGER NOT NULL,
  item_count    INTEGER NOT NULL,
  confirm_text  TEXT    NOT NULL,
  issue_date    TEXT,
  status        TEXT    NOT NULL DEFAULT 'pending',   -- pending/running/done/failed
  message       TEXT,
  started_at    TEXT    NOT NULL,
  finished_at   TEXT
);

CREATE TABLE IF NOT EXISTS v3_transfer_doc_batch_item (
  id            INTEGER PRIMARY KEY,
  batch_id      INTEGER NOT NULL,
  doc_key       TEXT    NOT NULL,
  row_index     INTEGER NOT NULL,
  board_key     TEXT,
  payee_name    TEXT,
  amount_cents  INTEGER NOT NULL,
  summary       TEXT,
  month         TEXT,
  detail_json   TEXT,
  status        TEXT    NOT NULL DEFAULT 'pending',   -- pending/ok/failed
  draft_no      TEXT,                                  -- fill.js 回执的 OA fdId
  result_json   TEXT,
  UNIQUE(doc_key, row_index, amount_cents)
);

CREATE INDEX IF NOT EXISTS v3_transfer_doc_batch_item_batch ON v3_transfer_doc_batch_item(batch_id);
