'use strict';
// 配置校验 · 凭证与科目：转账社保不拆比例（D5）、借款单（D6）、费用类型（F-134）、车辆科目（F-335）、附单据数（F-006）
const { req } = require('./_util');

/** D5：转账凭证社保不得按比例拆；拆分前置校验关键词必填 */
function p2D5Transfer(c) {
  const r = c.rules;
  req((r.transferVoucher.kinds || []).every(k => !(k.split || []).some(s => 'ratio' in s)), 'D5/F-242：transfer-voucher.json 社保不得按比例拆');
  req(Array.isArray(r.voucherRender.transferSplitRequired.keywords) && r.voucherRender.transferSplitRequired.keywords.length, 'D5：voucher-render.json#transferSplitRequired.keywords 必填');
}

/** D6：借款单口径 */
function p2D6Loan(c) {
  const r = c.rules;
  const t = c.templates;
  const L = r.loan;
  req(L.selfTransfer && (L.selfTransfer.applicants || []).includes('项目负责人'), 'D6：loan.json#selfTransfer.applicants 缺项目负责人');
  req((L.staffOnlyKeywords || []).includes('示例客户G') && (L.creditForceOverKeywords || []).includes('示例客户G'), 'D6：loan.json 缺示例客户G例外');
  req((L.knownPersons || []).includes('示例人员A'), 'D6：loan.json#knownPersons 缺示例人员A');
  req(Number.isInteger(L.thresholdCents) && L.thresholdCents > 0, 'loan.json#thresholdCents 必须为正整数分');
  req(!('loan' in t.loan), 'D6：voucher-templates/loan.json 不得再保留 loan 段（唯一来源 rules/loan.json）');
}

/** F-134 费用类型单向前缀取最长；F-335 车辆费用科目 */
function p2CostTypeAndReimb(c) {
  const r = c.rules;
  const t = c.templates;
  req(r.costType.direction === 'subjectStartsWithNode' && r.costType.pick === 'longest' && r.costType.ambiguous === 'manual', 'F-134：费用类型单向前缀、取最长、多候选转人工');
  const veh = (r.reimbSummary.categories || []).find(x => x.key === 'cheliang');
  const vehVar = (t.expense_invoice.variants || []).find(v => v.key === 'vehicle');
  req(veh && veh.subjectCode === '5501070601' && r.costType.vehicle.subjectCode === '5501070601', 'F-335：车辆费用科目必须为 5501070601');
  req(vehVar && vehVar.lines[0].subjectCode === '5501070601', 'F-335：报销模板车辆变体借方必须为 5501070601');
}

/** F-006 附单据数：模板与 voucher-render.json#attachment 一致 */
function p2Attachment(c) {
  const r = c.rules;
  const t = c.templates;
  const A = r.voucherRender.attachment;
  req(A.expense === 'invoices+docs' && A.settle === 'invoices+docs' && A.invoice === 'tickets+1' && A.tax === 1 && A.receipt === 2 && A.transfer_oa === 1 && A.prepay === 3, 'F-006：附单据数口径与裁决不符');
  req(t.receipt.attachment === A.receipt && t.transfer.attachment === A.transfer_oa && t.invoice.taxAttachment === A.tax, 'F-006：模板附单据数与 voucher-render.json#attachment 不一致');
}

/** 客商辅助自动补全（voucher-render.json#internalCounterparty / auxCounterpartySubjects）：不得在代码里硬编码公司名/科目码 */
function p2AuxCounterparty(c) {
  const vr = c.rules.voucherRender;
  req(typeof vr.internalCounterparty === 'string' && vr.internalCounterparty.trim(), 'voucher-render.json#internalCounterparty 必填（内部往来客商默认名称）');
  req(Array.isArray(vr.auxCounterpartySubjects) && vr.auxCounterpartySubjects.length > 0
    && vr.auxCounterpartySubjects.every(x => /^\d+$/.test(String(x))),
  'voucher-render.json#auxCounterpartySubjects 必须为非空科目码数组（客商辅助自动补全范围）');
}

/** 一票多单（共票组）合并生成凭证口径（voucher-render.json#settleShared） */
function p2SettleShared(c) {
  const vr = c.rules.voucherRender;
  const ss = vr.settleShared;
  req(ss && typeof ss === 'object', 'voucher-render.json#settleShared 必填（一票多单合并生成凭证口径）');
  req(typeof ss.enabled === 'boolean', 'settleShared.enabled 必须为布尔（共票组合并生成凭证开关）');
  req(['gross_ratio_largest_remainder', 'gross_ratio'].includes(ss.taxAllocate), 'settleShared.taxAllocate 非法（只允许 gross_ratio_largest_remainder / gross_ratio）');
  req(['default', 'first'].includes(ss.multiCatSummary), 'settleShared.multiCatSummary 非法（只允许 default / first）');
  req(typeof vr.settleCatDefault === 'string' && vr.settleCatDefault.trim(), 'settleShared 依赖 voucher-render.json#settleCatDefault 非空');
}

/** 2026-12-27 凭证草稿人工切换口径（voucher-switch.json）：关键科目必须与模板/借款规则一致，防两处漂移 */
function p2VoucherSwitch(c) {
  const r = c.rules;
  const t = c.templates;
  const S = r.voucherSwitch;
  req(S && typeof S === 'object', 'voucher-switch.json 必填（草稿人工切换口径）');
  const tr = S.transfer || {};
  req(tr.moneySubject && tr.moneySubject === t.transfer.credit.code, 'voucher-switch：transfer.moneySubject 必须与 transfer.json#credit.code 一致');
  const mat = S.material || {};
  const mainPublic = (t.material_purchase.variants || []).find(v => v.key === 'main_public');
  const mainReserve = (t.material_purchase.variants || []).find(v => v.key === 'main_reserve');
  const creditOf = v => ((v && (v.lines || []).find(l => l.side === 'credit')) || {}).subjectCode;
  req(mat.settleCredit && mat.settleCredit.code === creditOf(mainPublic), 'voucher-switch：material.settleCredit.code 必须与材料主材≥2万变体贷方科目一致');
  req(mat.borrowCredit && mat.borrowCredit.code === creditOf(mainReserve), 'voucher-switch：material.borrowCredit.code 必须与材料主材<2万变体贷方科目一致');
  const ln = S.loan || {};
  req(ln.creditOver && ln.creditOver.code === r.loan.creditOver.code && ln.creditUnder && ln.creditUnder.code === r.loan.creditUnder.code,
    'voucher-switch：loan.creditOver/creditUnder 必须与 loan.json 一致');
  const op = ln.ownerPay || {};
  req(op.credit && /^\d+$/.test(String(op.credit.code || '')) && op.credit.name && typeof op.summary === 'string' && op.summary.trim()
    && typeof op.purposeStripPattern === 'string' && op.purposeStripPattern.trim(),
  'voucher-switch：loan.ownerPay 必须配置贷方科目（code/name）、摘要模板与用途去「借款」正则');
  req(op.byBook && typeof op.byBook === 'object', 'voucher-switch：loan.ownerPay.byBook 必填（按账簿预配甲方客商与代付后缀）');
}

/** 2026-12-28 用户裁决：车辆费用按单据汇总出行；2026-12-30 用户裁决：招待费同样按单据汇总出行（voucher-render.json#expenseDocAggregate） */
function p2ExpenseDocAggregate(c) {
  const r = c.rules;
  const t = c.templates;
  const ea = r.voucherRender.expenseDocAggregate;
  req(ea && typeof ea === 'object', 'voucher-render.json#expenseDocAggregate 必填（车辆/招待费用按单据汇总出行口径）');
  req(Array.isArray(ea.variants), 'voucher-render.json#expenseDocAggregate.variants 必须为数组');
  req(ea.variants.includes('vehicle'),
    '2026-12-28 裁决：expenseDocAggregate.variants 必须包含 vehicle（车辆费用单按单据汇总：一行成本 + 一行税额）');
  req(ea.variants.includes('entertain'),
    '2026-12-30 裁决：expenseDocAggregate.variants 必须包含 entertain（招待费单按单据汇总：一行成本 + 一行税额，不逐发票出行）');
  const keys = ((t.expense_invoice.variants || []).map(v => v && v.key)).filter(Boolean);
  req(ea.variants.every(k => keys.includes(k)),
    `expenseDocAggregate.variants 含报销模板不存在的变体：${ea.variants.filter(k => !keys.includes(k)).join('/')}`);
}

/** 2026-12-30 用户要求：应付账款末级方向口径（voucher-check.json#leafSideRule），防串科目（付款记进结算额 / 结算记进付款额） */
function p2LeafSideRule(c) {
  const ls = (c.rules.voucherCheck || {}).leafSideRule;
  req(ls && typeof ls === 'object', 'voucher-check.json#leafSideRule 必填（2202 借方付款额 / 贷方结算额口径）');
  req(Array.isArray(ls.codePrefixes) && ls.codePrefixes.length > 0 && ls.codePrefixes.every(x => /^\d+$/.test(String(x))),
    'leafSideRule.codePrefixes 必须为非空数字前缀数组');
  req(/^\d+$/.test(String(ls.debitSuffix)) && /^\d+$/.test(String(ls.creditSuffix)) && String(ls.debitSuffix) !== String(ls.creditSuffix),
    'leafSideRule.debitSuffix/creditSuffix 必须为不同数字后缀');
  req(typeof ls.debitName === 'string' && ls.debitName.trim() && typeof ls.creditName === 'string' && ls.creditName.trim(),
    'leafSideRule.debitName/creditName 必填');
  req(Array.isArray(ls.exceptionSummaryKeywords), 'leafSideRule.exceptionSummaryKeywords 必须为数组');
}

module.exports = { p2D5Transfer, p2D6Loan, p2CostTypeAndReimb, p2Attachment, p2AuxCounterparty, p2SettleShared, p2VoucherSwitch, p2ExpenseDocAggregate, p2LeafSideRule };
