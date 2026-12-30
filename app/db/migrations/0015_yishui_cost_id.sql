-- 2026-12-10：易税费用类型树的「节点 ID」镜像（accountDetailCostId）
--
-- 背景（用户第 4 条）：11 期 35 号回写报「费用类型「其他」本地无唯一易税 ID
--   （易税费用类型树 ID 未镜像，转人工）」。
--
-- 根因：bookKeep 的 costType 必须是易税费用类型树的 accountDetailCostId，
--   而 3.0 只镜像了 yishui_cost_subject 的 code/name/level/parent/path，**丢了 ID**；
--   于是退回「按名称反查 v3_yishui_invoice_line 已回写的 cost_type」。
--   实测易税树里「其他」有三个节点（2026-12-10 costtree 实测）：
--     171 → code 55010699（合同履约成本\其他直接费\其他）
--     202 → code 55010799（合同履约成本\间接费用\其他）
--     241 → code 660299  （管理费用\其他）
--   而本地已回写过的行里「其他」同时对应 202（松岭/梅园）和 171（示例地区），
--   名称反查得到 2 个 ID → 判「无唯一 ID」→ 阻断。2.1 是每次直连 costtree 取
--   accountDetailCostId（10 分钟缓存），根本没有这一步反查，所以从没这个问题。
--
-- 做法：新增 v3_ 表存 code → cost_id，由 tools/fetch_yishui_costtree.mjs 从
--   /prod-api/reimbursement/account/costtree 拉取并 upsert（按 code 主键，幂等）。
--   不动 2.1 的 yishui_cost_subject 基表（迁移校验器只允许 v3_ 对象）。
-- 取用顺序（backend/app/queries/legacy/_shim/yishuiCostMap.js#pick 与
--   backend/gateway/sources.js#costTypeOf）：先查本表按节点 code 命中 → 命中即用；
--   未命中才退回原来的名称反查（并保留「无唯一 ID」阻断）。
CREATE TABLE IF NOT EXISTS v3_yishui_cost_id (
  code        TEXT PRIMARY KEY,          -- 费用类型节点 code（= 会计科目码，如 55010799）
  cost_id     TEXT NOT NULL,             -- 易税 accountDetailCostId（bookKeep 的 costType）
  name        TEXT,
  path        TEXT,
  parent_code TEXT,
  fetched_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS v3_yishui_cost_id_cost ON v3_yishui_cost_id(cost_id);
