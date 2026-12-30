-- 0019：易税「项目开票申请」镜像（2026-12-14，项目负责人要求方案 1）
--
-- 背景（D5）：开票单的「应承担的附加税费」在 OA 表单里只有合计（如 8,663.08），
--   缺城建税 / 教育费附加 / 地方教育附加三项源明细，凭证草稿因此被
--   surtax_split_missing 阻断。此前的三项是手工塞进 oa_document_field 的临时做法。
--
-- 源：易税 项目开票申请
--   列表 GET  /prod-api/invoice/detail/list?pageNum=&pageSize=   （行内只有 invoiceBillingDetailId 作主键）
--   详情 POST /prod-api/invoice/detail/getBillingDataByID  body 直接传 ID 字符串（传对象会 500）
--        → internalPaymentForm:
--            actuallyPaidVatAmount        本次应承担增值税
--            urbanConstructTaxAmount      城建税
--            eduAdditionTaxAmount         教育费附加
--            localEduAdditionTaxAmount    地方教育附加
--            addTaxAmount                 附加税合计
--            actuallyAndAdd               本次应扣减项目可用资金
--        注意：projectPaymentForm 是**预缴**口径（25,432.49 / 城建 1,271.62…），
--        不能用于应承担税金凭证，两项混用会算错。D5 不按 12% 比例拆分三项，取源明细原值。
--
-- 与 OA 单据的匹配：主键只有易税侧 ID，没有报账单号，只能按
--   项目 proId → 账簿 + 申请金额（分）+ 开票期间（YYYY-MM）匹配，匹配结果回填 oa_id。
--   匹配是建议性的：对不上就留 oa_id=NULL，不阻断同步。
--
-- 取用：localwrite/yishui_billing.js 写入；同时把三项 + billing_id 镜像进
--   oa_document_field（source='yishui_billing'），单据详情与 voucherDraftService 均按原路读取。
CREATE TABLE IF NOT EXISTS v3_yishui_billing (
  billing_id        TEXT PRIMARY KEY,   -- 易税 invoiceBillingDetailId
  pro_id            TEXT,               -- 易税 invoiceProjectId（9001/9004/9002/…）
  pro_name          TEXT,
  period            TEXT,               -- billingPeriod（YYYY-MM）
  status            TEXT,               -- 易税 status 码
  status_msg        TEXT,               -- resultMsg（如「已开票」）
  invoice_type      TEXT,
  amount_cents      INTEGER,            -- billingAmount（价税合计）
  tax_cents         INTEGER,            -- billingTax
  net_cents         INTEGER,            -- billingAmountNotTax
  rate              TEXT,               -- taxRate
  buyer_name        TEXT,               -- partyaName（甲方）
  contract_name     TEXT,               -- contractaName
  vat_cents         INTEGER,            -- 本次应承担增值税
  surtax_total_cents INTEGER,           -- 附加税合计
  city_cents        INTEGER,            -- 城建税
  edu_cents         INTEGER,            -- 教育费附加
  local_edu_cents   INTEGER,            -- 地方教育附加
  withhold_total_cents INTEGER,         -- 本次应扣减项目可用资金
  oa_id             INTEGER,            -- 匹配到的 oa_document.id（未匹配为 NULL）
  match_kind        TEXT,               -- pro_amount_period / pro_amount / ambiguous / unmatched
  matched_at        TEXT,
  fetched_at        TEXT NOT NULL,
  raw_json          TEXT                -- 详情原文（保留未建模字段，便于以后补口径）
);
CREATE INDEX IF NOT EXISTS v3_yishui_billing_pro ON v3_yishui_billing(pro_id, period);
CREATE INDEX IF NOT EXISTS v3_yishui_billing_oa ON v3_yishui_billing(oa_id);
