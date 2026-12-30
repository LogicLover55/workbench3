-- 2026-12-07：委托付款 v2.1
-- 计划科目的 relation_choose 选择器要求先有「财务组织编码 / 计划年月 / 账套名称」，
-- 缺一个就点不开（用户实测：点计划科目没反应）。财务组织编码在资金计划单上有（松岭 1555 / 梅园 1551），
-- 抓计划单时一并存下来，填单时带上。
ALTER TABLE v3_entrust_plan_row ADD COLUMN org_code TEXT;
ALTER TABLE v3_entrust_plan_doc ADD COLUMN org_code TEXT;
