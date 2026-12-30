-- 2026-12-09：OA 流程「税金」板块 —— 预缴税金完税证明登记
--
-- 背景：预缴增值税/附加税/企业所得税的完税证明目前靠人工抄进 NCC（松岭 10期28号、
-- 梅园 10期8号都是 6 行分录手工录）。本表存「上传的完税证明 + 解析出的税种明细 + 生成草稿的去向」，
-- 使「上传 → 解析 → 生成凭证草稿」可追溯、可重算、可作废。
--
-- 只登记凭据，不写外部系统：写 NCC 仍走凭证页网关，写易税与税金无关。
--
-- status：recognized（已解析待生成）/ draft_generated（已生成草稿）/ void（作废）
CREATE TABLE IF NOT EXISTS v3_tax_prepay (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  book           TEXT NOT NULL,
  period         TEXT,                       -- 税款所属期 YYYY-MM（取明细 earliest periodFrom）
  period_from    TEXT,
  period_to      TEXT,
  pay_date       TEXT,                       -- 入(退)库日期
  issue_date     TEXT,                       -- 填发日期
  cert_no        TEXT,                       -- 完税证明编号（No● 后那串）
  voucher_no     TEXT,                       -- 原凭证号（税票号，明细首行）
  taxpayer_id    TEXT,
  taxpayer_name  TEXT,
  tax_authority  TEXT,
  total_cents    INTEGER NOT NULL DEFAULT 0,
  rows_json      TEXT NOT NULL,              -- [{taxName,itemName,periodFrom,periodTo,payDate,amountCents,subjectCode,subjectName,auxProject,unknownTax}]
  remark         TEXT,
  file_name      TEXT,
  file_path      TEXT,
  file_size      INTEGER,
  ocr_source     TEXT NOT NULL DEFAULT 'pdf-text',
  ocr_json       TEXT,                       -- 原始解析（header/rows/warnings/text 摘要）
  status         TEXT NOT NULL DEFAULT 'recognized' CHECK (status IN ('recognized','draft_generated','void')),
  draft_id       INTEGER,
  note           TEXT,
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS v3_tax_prepay_period ON v3_tax_prepay(book, period, status);
CREATE UNIQUE INDEX IF NOT EXISTS v3_tax_prepay_cert ON v3_tax_prepay(book, cert_no) WHERE cert_no IS NOT NULL;
