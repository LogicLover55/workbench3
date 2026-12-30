'use strict';
/**
 * 3.0 原生规则适配层（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/rules.js。
 * 同名函数转调 3.0 P2 纯规则（backend/domain/rules），口径 R 由此注入。
 * 规则只认 3.0 已校验配置（rt().R），调用方不再传配置参数。
 */
const N = require('../../../domain/rules');
const { rt } = require('../_runtime');

const R = () => rt().R;

/** 解析函数形参名（从源码签名，不靠 f.length —— 默认参数/解构会骗过 length） */
function paramNames(f) {
  let s = '';
  try { s = Function.prototype.toString.call(f).trim(); } catch (_) { return null; }
  let m = s.match(/^(?:async\s+)?function\b[^(]*\(([^)]*)\)/)
    || s.match(/^(?:async\s+)?\(([^)]*)\)\s*=>/)
    || s.match(/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/);
  if (!m) return null;
  const raw = m[1] == null ? '' : String(m[1]).trim();
  if (!raw) return [];
  const out = []; let depth = 0; let buf = '';
  for (const ch of raw) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { out.push(buf); buf = ''; } else buf += ch;
  }
  out.push(buf);
  return out.map(x => x.split('=')[0].replace(/\s+/g, '').trim()).filter(Boolean);
}

/**
 * fn(a1..a_{n-1}, R)：仅当源码签名**最后一个形参就是 R** 时才注入 R；
 * 不以 R 结尾的纯函数（如 voucherRender.chooseDebitOf(tpl, variant) / isUnmatched(variant)）
 * 真实参数原样透传（2026-12-16 收口，测试 tests/api/shim_rules_contract.test.js 守着）。
 */
function takesR(f) {
  const names = paramNames(f);
  if (!names) return null;
  return names.length > 0 && names[names.length - 1] === 'R';
}
function bindFn(f) {
  const wantR = takesR(f);
  if (wantR === false) return (...a) => f(...a);
  const names = wantR === true ? paramNames(f) : null;
  const n = names ? names.length : f.length;
  return (...a) => {
    const args = a.slice(0, Math.max(0, n - 1));
    while (args.length < n - 1) args.push(undefined);
    return f(...args, R());
  };
}

function adapter(name, mod, special = {}) {
  return new Proxy({}, {
    get(_, k) {
      if (typeof k === 'symbol') return undefined;
      if (k in special) { const v = special[k]; return typeof v === 'function' && v.lazy ? v() : v; }
      const f = mod[k];
      if (typeof f === 'function') return bindFn(f);
      if (f !== undefined) return f;
      return undefined;
    },
  });
}
const lazy = (fn) => Object.assign(fn, { lazy: true });

const processClassify = adapter('processClassify', N.processClassify, {
  CATS: lazy(() => R().processClassify.cats),
  CAT_NAME: lazy(() => Object.fromEntries(R().processClassify.cats.map(c => [c.key, c.name]))),
});
const subjectRole = adapter('subjectRole', N.subjectRole, { PATH_ROLE: lazy(() => R().subjectRole.pathRole) });
const labels = adapter('labels', N.labels, { book: (key) => N.labels.book(key, rt().cfg.books, R()) });
const voucherRender = adapter('voucherRender', N.voucherRender, {
  LOAN_CFG_DEFAULT: lazy(() => R().loan),
  /** 可抵扣分或 null；3.0 走 D2 deduction.deductionOf */
  dedOf: (inv) => { const d = N.deduction.deductionOf(inv, R()); return d.state === 'ok' ? d.cents : null; },
  chooseDebitOf: (tpl, variant) => N.voucherRender.chooseDebitOf(tpl, variant),
  isUnmatched: (variant) => N.voucherRender.isUnmatched(variant),
});

module.exports = {
  labels, processClassify, subjectRole, voucherRender,
  cashflow: adapter('cashflow', N.cashflow),
  voucherSwitch: adapter('voucherSwitch', N.voucherSwitch),
  closingVoucher: adapter('closingVoucher', N.closingVoucher),
  invoiceLedger: adapter('invoiceLedger', N.invoiceLedger),
  voucher: adapter('voucher', N.voucher),
  needInvoice: adapter('needInvoice', N.needInvoice),
  status: adapter('status', N.status),
  closure: adapter('closure', N.closure),
  exceptions: adapter('exceptions', N.exceptions),
  costAttribution: adapter('costAttribution', N.costAttribution),
  invoiceTickets: adapter('invoiceTickets', N.invoiceTickets),
};
