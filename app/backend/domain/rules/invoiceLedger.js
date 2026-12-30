'use strict';
/**
 * 未认证进项票台账口径（3.0，纯函数）——对应 2.1 rules/invoiceLedger.js
 *   不重算抵扣额；认证状态只由易税推导（labels.yishuiCertified）；不猜所属单位。
 * 口径：config/rules/ledger.json（R.ledger）
 */
const { need, needObj, re, str, cents, fmt } = require('./_kit');

const VERSION = 'ledger-v3.0';
const W = 'ledger.json';

/** 税率（仅展示）：票面 税额/不含税金额 反推并吸附到法定档位。用整数运算避免浮点误差 */
function rateOf(amountCents, taxCents, R) {
  const D = needObj(R, 'ledger.rateDisplay', W);
  const a = cents(amountCents) || 0;
  const t = cents(taxCents) || 0;
  if (!a || !t) return null;
  const raw = (t / a) * 100;
  const snapped = D.brackets.find(b => Math.abs(raw - b) <= D.snapPercentPoints);
  const pct = snapped != null ? snapped : Math.round(raw * 100) / 100;
  return (Number.isInteger(pct) ? String(pct) : pct.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')) + D.suffix;
}

/** 所属单位：OA 标题首段 → 易税 pro_name 主体 → 未关联 */
function companyOf(opt, R) {
  const C = needObj(R, 'ledger.companyFromTitle', W);
  const fallback = need(R, 'ledger.fallbackCompany', W);
  const title = str(opt.title);
  if (title) {
    const seg = title.split(re(C.splitPattern))[0].trim();
    if (seg && seg.length <= C.maxLen && re(C.mustMatchPattern).test(seg) && !re(C.headRejectPattern).test(seg.slice(0, C.headRejectLen))) return seg;
  }
  const pro = str(opt.proName);
  for (const [k, v] of Object.entries(needObj(R, 'ledger.proNameCompanyMap', W))) if (pro.includes(k)) return v;
  return opt.bookLabel ? `${opt.bookLabel}（${fallback}）` : fallback;
}

/** 凭证号码展示：YYYY年M月N# */
function voucherText(opt, R) {
  if (!opt || opt.period == null || opt.no == null) return null;
  const P = needObj(R, 'ledger.voucherTextParts', W);
  return fmt(need(R, 'ledger.voucherTextTemplate', W), {
    year: opt.year == null ? '' : String(opt.year) + P.yearSuffix,
    period: String(Number(opt.period)) + P.periodSuffix,
    no: opt.no,
  });
}

/** 是否进未认证台账：有税额（needTax）且易税未认证 */
function inLedger(inv, certified, R) {
  const needTax = need(R, 'ledger.needTax', W);
  if (needTax && !(cents(inv.taxCents) > 0)) return false;
  return !certified;
}

module.exports = { VERSION, rateOf, companyOf, voucherText, inLedger };
