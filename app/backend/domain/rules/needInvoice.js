'use strict';
/**
 * 需票判定（3.0，纯函数）——对应 2.1 rules/needInvoice.js
 * 口径：config/rules/process-types.json（R.processTypes）。人工结论 needs_invoice_final 优先。
 */
const { need, needObj } = require('./_kit');

const VERSION = 'need-v3.0';
const W = 'process-types.json';

/**
 * @param {{processType:string|null, needsInvoiceFinal:0|1|null}} doc
 * @param {object} R cfg.rules
 */
function judge(doc, R) {
  const types = needObj(R, 'processTypes.types', W);
  const A = needObj(R, 'processTypes.actions', W);
  const t = doc.processType ? types[doc.processType] : null;
  if (doc.needsInvoiceFinal === 0 || doc.needsInvoiceFinal === 1) {
    const needInv = doc.needsInvoiceFinal === 1;
    const action = needInv
      ? (t && t.missingAction && t.missingAction !== A.notApplicable ? t.missingAction : A.manualNeedDefault)
      : A.notApplicable;
    return { need: needInv, action, source: 'manual', reason: '人工结论', version: VERSION };
  }
  if (!doc.processType || !t) {
    return { need: null, action: A.unknownType, source: 'undecided',
      reason: `流程类型未知（${doc.processType || '空'}），需人工判定`, version: VERSION };
  }
  if (t.needsInvoice === null || t.needsInvoice === undefined) {
    return { need: null, action: A.undecided, source: 'undecided',
      reason: `类目「${t.name || doc.processType}」不产生费用类支出，需人工确认是否需票`, version: VERSION };
  }
  if (t.needsInvoice === false) {
    return { need: false, action: A.notApplicable, source: 'type', reason: `类目「${t.name || doc.processType}」无需发票`, version: VERSION };
  }
  return { need: true, action: t.missingAction || need(A, 'manualNeedDefault', W), source: 'type',
    reason: `类目「${t.name || doc.processType}」需要发票`, version: VERSION };
}

function judgeAll(docs, R) {
  const out = new Map();
  for (const d of docs) out.set(d.id, judge(d, R));
  return out;
}

/** 付款类：不要票但要记账（process-types.needVoucher） */
function needVoucher(processType, R) {
  const t = needObj(R, 'processTypes.types', W)[processType];
  return !!(t && t.needVoucher);
}
/** 是否进发票关联池 */
function poolEligible(processType, R) {
  const t = needObj(R, 'processTypes.types', W)[processType];
  return !(t && t.poolEligible === false);
}

module.exports = { judge, judgeAll, needVoucher, poolEligible, VERSION };
