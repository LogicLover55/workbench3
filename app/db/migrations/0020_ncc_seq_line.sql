-- 2026-12-20 阶段 1：NCC 序时账分录（含未记账）—— 3.0 自有表，统一 v3_ 前缀
--
-- 来源：NCC /nccloud/gl/accountrep/sequencebooksquery.do（序时账-查询），由 tools/ncc_seq.js 拉取、
-- backend/localwrite/ncc_seq.js 落库。每期按 (book, period) 全量替换。
-- 已过滤每期期末「总计」行（无 link.pk_voucher / subjcode）。
-- posted：1 已记账 / 0 未记账 / NULL 未知（含未记账批次且报文未带逐行记账标志时）。
CREATE TABLE IF NOT EXISTS v3_ncc_seq_line (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  book         TEXT NOT NULL,              -- 账套 key（proj_a / proj_b / proj_c / proj_d）
  period       TEXT NOT NULL,              -- 'YYYY-MM'
  voucher_pk   TEXT NOT NULL,              -- link.pk_voucher（与 ncc_voucher.pk_voucher 同源）
  voucher_no   TEXT,                       -- voucherinfo（记-0001）
  line_no      INTEGER NOT NULL,           -- detailindex（分录序号）
  biz_date     TEXT,                       -- businessdate
  subject_code TEXT NOT NULL,              -- subjcode
  subject_name TEXT,                       -- subjname（含父子路径）
  summary      TEXT,                       -- explanation
  debit_cents  INTEGER NOT NULL DEFAULT 0, -- 借方本币（分），红字为负
  credit_cents INTEGER NOT NULL DEFAULT 0, -- 贷方本币（分），红字为负
  aux_text     TEXT,                       -- assinfo 原文（【客商：…】【项目：…】）
  unit_name    TEXT,                       -- unitname
  posted       INTEGER,                    -- 1 已记账 / 0 未记账 / NULL 未知
  fetched_at   TEXT NOT NULL,
  UNIQUE(book, voucher_pk, line_no)
);
CREATE INDEX IF NOT EXISTS v3_ix_seq_period  ON v3_ncc_seq_line(book, period);
CREATE INDEX IF NOT EXISTS v3_ix_seq_subject ON v3_ncc_seq_line(book, subject_code);
CREATE INDEX IF NOT EXISTS v3_ix_seq_voucher ON v3_ncc_seq_line(book, voucher_pk);

-- 每簿每期最近一次拉取的摘要（序时账查询页的「同步于」、健康栏勾稽用）
CREATE TABLE IF NOT EXISTS v3_ncc_seq_sync (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  book         TEXT NOT NULL,
  period       TEXT NOT NULL,
  voucher_state TEXT NOT NULL DEFAULT '0', -- 本次拉取口径：0 已记账 / 1 未记账 / '' 全部
  rows         INTEGER NOT NULL DEFAULT 0,
  vouchers     INTEGER NOT NULL DEFAULT 0,
  debit_cents  INTEGER NOT NULL DEFAULT 0,
  credit_cents INTEGER NOT NULL DEFAULT 0,
  duration_ms  INTEGER,
  synced_at    TEXT NOT NULL,
  UNIQUE(book, period)
);
