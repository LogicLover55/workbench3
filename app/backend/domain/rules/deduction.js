'use strict';
/**
 * 抵扣额口径（3.0 新增的公用纯函数，供 status / closure / exceptions / voucher / voucherRender 共用）
 *
 * D2（2026-11-25）：可抵扣票种只认 config/rules/deduction.json#deductibleTypes（01/08/31/51/61/M0，不含 04/10 普票）。
 * R-01：抵扣额只取易税结果，工作台不自算。
 *   - 可抵扣票种：易税给了数 → 用它；没给 → 税额为 0 且 skipZeroTax 时按 0，否则「缺抵扣额」阻断（绝不按 0 记）
 *   - 不可抵扣票种（nonDeductibleTypes）：抵扣额恒 0；易税若给了 >0 → 「票种与抵扣冲突」阻断转人工
 *   - 两张清单都没登记的票种：阻断（D5：口径缺失不猜）
 */
const { need, needArr, str, cents } = require('./_kit');

const VERSION = 'deduction-v3';

function typeOf(inv) { return str(inv && (inv.invoiceType != null ? inv.invoiceType : inv.typeCode)); }

function classOf(type, R) {
  const t = str(type);
  if (needArr(R, 'deduction.deductibleTypes', 'deduction.json').includes(t)) return 'deductible';
  if (needArr(R, 'deduction.nonDeductibleTypes', 'deduction.json').includes(t)) return 'non_deductible';
  return 'unregistered';
}

/** 优先不抵扣但必须先过易税的票种（2026-12-27 裁决：90 公路汽车客运票） */
function isPreferNonDeductible(type, R) {
  const arr = (R && R.deduction && R.deduction.preferNonDeductibleTypes) || [];
  return Array.isArray(arr) && arr.map(String).includes(str(type));
}

/**
 * @returns {{state:'ok'|'missing'|'conflict'|'unregistered', cents:number|null, cls:string, reason:string}}
 */
function deductionOf(inv, R) {
  const t = typeOf(inv);
  const cls = classOf(t, R);
  const tax = cents(inv.taxCents, '税额') || 0;
  const ded = cents(inv.deductibleCents, '抵扣额');
  const skipZero = need(R, 'status.deduction.skipZeroTax', 'status.json') === true;
  if (cls === 'unregistered') return { state: 'unregistered', cents: null, cls, reason: `票种 ${t || '空'} 未登记可抵扣/不可抵扣口径` };
  if (cls === 'non_deductible') {
    // 2026-12-27：90 优先按不可抵扣，但仍必须先让易税算过 —— 易税没给数（null）仍算 missing；
    //   易税按不抵扣通过（0）→ 0；易税不抵扣过不去、回退按可抵扣算出的正数 → 按易税抵扣额（不判冲突）。
    if (isPreferNonDeductible(t, R)) {
      if (ded == null) return { state: 'missing', cents: null, cls, reason: `票种 ${t} 待易税计算抵扣额（先按不抵扣过易税，过不去按可抵扣）` };
      if (ded > 0) return { state: 'ok', cents: ded, cls, reason: '易税不抵扣未通过，按易税抵扣额' };
      return { state: 'ok', cents: 0, cls, reason: '不可抵扣票种（易税按不抵扣通过）' };
    }
    if (ded != null && ded > 0) return { state: 'conflict', cents: null, cls, reason: `票种 ${t} 不可抵扣，但易税给出抵扣额 ${ded} 分` };
    return { state: 'ok', cents: 0, cls, reason: '不可抵扣票种' };
  }
  if (ded != null) return { state: 'ok', cents: ded, cls, reason: '易税抵扣额' };
  if (skipZero && tax === 0) return { state: 'ok', cents: 0, cls, reason: '零税额' };
  return { state: 'missing', cents: null, cls, reason: '易税未返回抵扣额' };
}

/** 一组票的抵扣环节是否已过（状态机与闭环共用，只算一次） */
function deductionState(invoices, R) {
  const list = invoices || [];
  const rows = list.map(i => ({ inv: i, d: deductionOf(i, R) }));
  const bad = k => rows.filter(r => r.d.state === k).map(r => r.inv.invoiceNo);
  const missingNos = bad('missing');
  const conflictNos = bad('conflict');
  const unregisteredNos = bad('unregistered');
  return {
    ok: missingNos.length + conflictNos.length + unregisteredNos.length === 0,
    needCount: list.length, pendingCount: 0,
    missingCount: missingNos.length, conflictCount: conflictNos.length, unregisteredCount: unregisteredNos.length,
    pendingNos: [], missingNos: missingNos.slice(0, 10), conflictNos: conflictNos.slice(0, 10), unregisteredNos: unregisteredNos.slice(0, 10),
    version: VERSION,
  };
}

module.exports = { VERSION, classOf, deductionOf, deductionState, typeOf, isPreferNonDeductible };
