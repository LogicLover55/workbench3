-- 2026-12-05：资金计划 → 委托付款申请（OA 草稿）
-- 迁移守卫只允许 v3_ 前缀对象，故表名统一 v3_entrust_*。
--
-- 设计要点：
--   1. v3_entrust_plan_row 是「资金计划明细行」的抓取缓存，每次 refresh 全量 upsert；
--      主键业务键 = (plan_fd_id, row_index)，row_fd_id 是 OA 明细行自身 fdId（幂等辅助）。
--   2. v3_entrust_draft 记录本工具生成过的委托付款草稿，用于「重复发起」拦截与批次回读；
--      UNIQUE(plan_fd_id,row_index,amount_cents) 允许同一行分多次按不同金额发起。
--   3. 金额一律整数分（3.0 铁律），展示时再转元。

CREATE TABLE IF NOT EXISTS v3_entrust_plan_row (
  id             INTEGER PRIMARY KEY,
  plan_fd_id     TEXT    NOT NULL,
  plan_doc_no    TEXT,
  plan_month     TEXT,
  org_id         TEXT,
  org_name       TEXT,
  company_id     TEXT,
  company_name   TEXT,
  account_set    TEXT,
  row_index      INTEGER NOT NULL,
  row_fd_id      TEXT,
  subject_code   TEXT,
  subject_name   TEXT,
  payee_code     TEXT,
  payee_name     TEXT,
  team_code      TEXT,
  team_name      TEXT,
  settle_cents   INTEGER,
  paid_cents     INTEGER,
  debt_cents     INTEGER,
  apply_cents    INTEGER,
  approved_cents INTEGER,
  note           TEXT,
  blocked        INTEGER NOT NULL DEFAULT 0,
  block_reasons  TEXT,
  warnings       TEXT,
  fetched_at     TEXT    NOT NULL,
  UNIQUE(plan_fd_id, row_index)
);

CREATE INDEX IF NOT EXISTS v3_entrust_plan_row_month ON v3_entrust_plan_row(plan_month);
CREATE INDEX IF NOT EXISTS v3_entrust_plan_row_payee ON v3_entrust_plan_row(payee_name);

CREATE TABLE IF NOT EXISTS v3_entrust_draft (
  id           INTEGER PRIMARY KEY,
  batch_id     TEXT    NOT NULL,
  plan_fd_id   TEXT    NOT NULL,
  row_index    INTEGER NOT NULL,
  row_fd_id    TEXT,
  amount_cents INTEGER NOT NULL,
  summary      TEXT,
  oa_fd_id     TEXT,
  status       TEXT    NOT NULL,
  error        TEXT,
  created_at   TEXT    NOT NULL,
  UNIQUE(plan_fd_id, row_index, amount_cents)
);

CREATE INDEX IF NOT EXISTS v3_entrust_draft_batch ON v3_entrust_draft(batch_id);
