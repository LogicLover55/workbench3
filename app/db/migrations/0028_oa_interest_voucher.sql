-- 2026-12-28：项目计息 → 凭证草稿 关联（参考松岭 2026-09 第48号凭证生成凭证草稿）
--
-- 一行计息明细（v3_oa_interest_row.id）对应一张凭证草稿（voucher_draft.id）。
-- 草稿作废（voucher_draft.status='cancelled'）后允许重新生成，重新生成时覆盖本行（ON CONFLICT(row_id) DO UPDATE）。
-- 历史已入账的手工凭证（如松岭 9期48号、6期39号、竹溪 9期7号）不在此表，列表按同账簿+期间+借方金额+摘要关键词匹配 ncc_voucher 展示。
CREATE TABLE IF NOT EXISTS v3_oa_interest_voucher (
  row_id       INTEGER PRIMARY KEY,
  doc_id       INTEGER NOT NULL,
  book         TEXT NOT NULL,
  draft_id     INTEGER NOT NULL,
  draft_no     TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  operator     TEXT NOT NULL DEFAULT 'web'
);
CREATE INDEX IF NOT EXISTS v3_oa_interest_voucher_draft ON v3_oa_interest_voucher(draft_id);
