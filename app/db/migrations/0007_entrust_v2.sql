-- 2026-12-06：委托付款 v2
--   ① 计划单头单独建表：OA 流程板块不再展示资金计划，改由委托付款板块按项目列计划单 → 展开明细
--   ② 历史委托付款单缓存：用于「已发起」额度自动扣减与客商开户行/账号反查
--   ③ 批次核对：fill.js 结果只是本地回执，最终以草稿箱标题回读为准
-- 迁移守卫只允许 v3_ 前缀对象。

CREATE TABLE IF NOT EXISTS v3_entrust_plan_doc (
  plan_fd_id     TEXT PRIMARY KEY,
  doc_no         TEXT,
  plan_month     TEXT,
  org_id         TEXT,
  org_name       TEXT,
  book           TEXT,
  account_set    TEXT,
  is_adjust      INTEGER NOT NULL DEFAULT 0,
  skip_reason    TEXT,
  row_count      INTEGER NOT NULL DEFAULT 0,
  approved_cents INTEGER NOT NULL DEFAULT 0,
  fetched_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS v3_entrust_plan_doc_book ON v3_entrust_plan_doc(book, plan_month);

-- 历史委托付款单（含本工作台之外的、人工发起的）：一行 = 一张单（委托付款单没有明细表）
CREATE TABLE IF NOT EXISTS v3_entrust_hist_pay (
  pay_fd_id     TEXT PRIMARY KEY,
  doc_no        TEXT,
  doc_status    TEXT,
  plan_month    TEXT,
  subject_code  TEXT,
  subject_name  TEXT,
  payee_code    TEXT,
  payee_name    TEXT,
  amount_cents  INTEGER NOT NULL DEFAULT 0,
  bank_account  TEXT,
  bank_name     TEXT,
  apply_date    TEXT,
  fetched_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS v3_entrust_hist_pay_key ON v3_entrust_hist_pay(plan_month, subject_code, payee_code);
CREATE INDEX IF NOT EXISTS v3_entrust_hist_pay_payee ON v3_entrust_hist_pay(payee_code);

-- 明细行补项目维度与客商银行（刷新时按客商编码反查历史单带出）
ALTER TABLE v3_entrust_plan_row ADD COLUMN book TEXT;
ALTER TABLE v3_entrust_plan_row ADD COLUMN payee_bank_account TEXT;
ALTER TABLE v3_entrust_plan_row ADD COLUMN payee_bank_name TEXT;

-- 批次核对：saved 只是 fill.js 回执，草稿箱回读后写 ok / mismatch / missing
ALTER TABLE v3_entrust_draft ADD COLUMN verify_status TEXT;
ALTER TABLE v3_entrust_draft ADD COLUMN verify_title TEXT;
ALTER TABLE v3_entrust_draft ADD COLUMN verify_at TEXT;
