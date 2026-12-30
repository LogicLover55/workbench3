-- 2026-12-25：OA 流程「项目计息」板块 —— 项目借款计息表（XMJKJSB*）抓取与按账簿展示
--
-- 背景：项目借款计息表是机关级 OA 单据，一张表含多个项目行（明细表1），各项目按
-- books.json 的账簿归属分别属于松岭 / 竹溪 / ...；OA 流程单列表按「一个单据归属一个账簿」
-- 入 oa_document，装不下这种共享单据，故单独落两张表（不入 oa_document、不走凭证状态机）。
--
-- v3_oa_interest_doc：单据头（主字段 日期 / 编号 / 合计 + OA 状态 / 发起人）
-- v3_oa_interest_row：明细表行（项目名称 / 借款余额 / 借款利率 / 起息日 / 截止日 / 计息金额 / 备注）
--   book：按项目名称匹配 books.json 得到的账簿 key（匹配不上为 NULL，行仍保留）
-- 金额一律整数分。
CREATE TABLE IF NOT EXISTS v3_oa_interest_doc (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no        TEXT NOT NULL UNIQUE,
  fd_id         TEXT NOT NULL,
  title         TEXT,
  applicant     TEXT,
  oa_status     TEXT,
  doc_date      TEXT,
  doc_code      TEXT,
  total_cents   INTEGER,
  create_time   TEXT,
  completed_at  TEXT,
  source_hash   TEXT,
  fetched_at    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS v3_oa_interest_row (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id              INTEGER NOT NULL,
  row_no              INTEGER NOT NULL,
  book                TEXT,
  project_name        TEXT,
  loan_balance_cents  INTEGER,
  rate                TEXT,
  start_date          TEXT,
  end_date            TEXT,
  interest_cents      INTEGER,
  remark              TEXT,
  raw_json            TEXT,
  UNIQUE (doc_id, row_no)
);
CREATE INDEX IF NOT EXISTS v3_oa_interest_row_book ON v3_oa_interest_row(book, doc_id);
CREATE INDEX IF NOT EXISTS v3_oa_interest_doc_date ON v3_oa_interest_doc(doc_date);
