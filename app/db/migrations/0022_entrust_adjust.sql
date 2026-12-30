-- 2026-12-21：资金计划调整申请（XMZJFPJHTZ）接入
--   调整申请明细行与计划单明细行同表（v3_entrust_plan_row），靠 is_adjust 区分：
--     is_adjust = 1：来自调整申请，批准数 = 计划内批准数 + 计划外批准数
--     approved_in_cents / approved_out_cents：调整单的两列拆分（计划单行为 NULL），供页面展示与核对
--   累计结算/累计付款/欠款额照录调整单原值（客商累计数），驾驶舱汇总时只取 is_adjust = 0 的行。
-- 迁移守卫只允许 v3_ 前缀对象。

ALTER TABLE v3_entrust_plan_row ADD COLUMN is_adjust INTEGER NOT NULL DEFAULT 0;
ALTER TABLE v3_entrust_plan_row ADD COLUMN approved_in_cents INTEGER;
ALTER TABLE v3_entrust_plan_row ADD COLUMN approved_out_cents INTEGER;

CREATE INDEX IF NOT EXISTS v3_entrust_plan_row_adjust ON v3_entrust_plan_row(book, is_adjust);
