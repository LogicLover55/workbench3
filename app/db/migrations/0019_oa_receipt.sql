-- 2026-12-18：OA 流程「收款」页签 —— 按收款金额发起「公司内部资金转账审批表」（只暂存 OA 草稿箱）
--
-- 背景：收到项目工程款后，需要按「收款金额 − 上交平台管理费（其他）」的金额发起
-- 公司内部资金转账审批表（OA 流程类型 receipt，模板 OAID0002）。
-- 本表只记工作台自己的发起台账（入参 + 算好的金额 + 填表快照 + OA 回执），
-- 真正打开 OA 新增页填表/暂存由 tools/oa_receipt_fill.js 经本机调试 Chrome（CDP 9222）完成。
--
-- status：pending（已建待填）/ saved（已暂存 OA 草稿）/ failed（填表或暂存失败）
-- 金额一律整数分；fee_rate 存百分数（如 1.5 表示 1.5%）。
CREATE TABLE IF NOT EXISTS v3_oa_receipt (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  book           TEXT NOT NULL,
  project_name   TEXT NOT NULL,              -- 申请单位（OA 部门名称）
  dept_id        TEXT,                       -- 申请单位 OA 部门 id
  doc_date       TEXT NOT NULL,              -- 表单「日期」YYYY-MM-DD
  gross_cents    INTEGER NOT NULL,           -- 收款金额（用户填写）
  fee_rate       REAL NOT NULL,              -- 上交平台管理费比例（百分数）
  fee_cents      INTEGER NOT NULL,           -- 其他 = round(收款金额 × 比例)
  transfer_cents INTEGER NOT NULL,           -- 转出金额（小写）= 收款金额 − 其他
  remark         TEXT NOT NULL,              -- 备注：XX项目工程款
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','saved','failed')),
  oa_fd_id       TEXT,                       -- 暂存成功后的 OA fdId
  oa_doc_no      TEXT,                       -- OA 编号（如 ID0071）
  error          TEXT,
  payload_json   TEXT,                       -- 填表字段快照（审计/重放用）
  created_at     TEXT NOT NULL,
  finished_at    TEXT
);
CREATE INDEX IF NOT EXISTS v3_oa_receipt_book ON v3_oa_receipt(book, id);
CREATE INDEX IF NOT EXISTS v3_oa_receipt_status ON v3_oa_receipt(status);
