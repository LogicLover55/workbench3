-- 2026-12-23：OA 流程「借款」页签 —— 按借款金额发起「借款凭单（易税）」（只暂存 OA 草稿箱）
--
-- 背景：日常发起税金备用金借款（如松岭项目本月开票预交增值税、附加税、企业所得税），
-- 用户只输入借款金额，其余字段自动带出，提交 OA 模板 OAID0001
-- 的借款凭单（OA 流程类型 loan），参考单据 示例单号。
-- 本表只记工作台自己的发起台账（入参 + 算好的金额/大写 + 填表快照 + OA 回执），
-- 真正打开 OA 新增页填表/暂存由 tools/oa_loan_fill.js 经本机调试 Chrome（CDP 9222）完成。
--
-- status：pending（已建待填）/ saved（已暂存 OA 草稿）/ failed（填表或暂存失败）
-- 金额一律整数分。
CREATE TABLE IF NOT EXISTS v3_oa_loan (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  book           TEXT NOT NULL,
  project_name   TEXT NOT NULL,              -- 所属部门（OA 部门名称）
  dept_id        TEXT,                       -- 所属部门 OA 部门 id
  doc_date       TEXT NOT NULL,              -- 表单「日期」YYYY-MM-DD
  amount_cents   INTEGER NOT NULL,           -- 借款金额（用户填写；表单「小写」/收款金额）
  amount_upper   TEXT NOT NULL,              -- 大写（与 OA 联动一致）
  purpose        TEXT NOT NULL,              -- 借款用途（默认 备用金借款）
  payee          TEXT NOT NULL,              -- 收款人（默认 项目负责人）
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','saved','failed')),
  oa_fd_id       TEXT,                       -- 暂存成功后的 OA fdId
  oa_doc_no      TEXT,                       -- OA 编号（如 JKPD(YS)202612xxxx）
  error          TEXT,
  payload_json   TEXT,                       -- 填表字段快照（审计/重放用）
  created_at     TEXT NOT NULL,
  finished_at    TEXT
);
CREATE INDEX IF NOT EXISTS v3_oa_loan_book ON v3_oa_loan(book, id);
CREATE INDEX IF NOT EXISTS v3_oa_loan_status ON v3_oa_loan(status);
