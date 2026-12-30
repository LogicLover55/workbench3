'use strict';
/**
 * 3.0 原生：同步前置检查（2026-12-17 Phase 5）
 * 原实现：legacy/_shim/precheck.js。只检查本地库，不探测 OA / 易税 / NCC（读接口不调外部系统）。
 */
const { rt } = require('./_runtime');

async function checkDb() {
  try {
    const r = rt().repo;
    const c = {
      oa: r.get('SELECT COUNT(*) c FROM v3_oa_document').c,
      inv: r.get('SELECT COUNT(*) c FROM v3_invoice').c,
      vch: r.get('SELECT COUNT(*) c FROM v3_ncc_voucher_active').c,
    };
    return { key: 'db', label: '数据库', ok: true, detail: `正常（只读）｜单据 ${c.oa}／发票 ${c.inv}／凭证 ${c.vch}` };
  } catch (e) { return { key: 'db', label: '数据库', ok: false, detail: e.message }; }
}
const skipped = (key, label) => async () => ({ key, label, ok: null, skipped: true, detail: '未检查（这里只看本地库；实际连接情况以同步结果为准）' });
const checkOa = skipped('oa', 'OA 会话');
const checkYishui = skipped('yishui', '易税会话');
const checkNcc = skipped('ncc', 'NCC 内网');

async function runPrecheck(only = null) {
  const map = { db: checkDb, oa: checkOa, yishui: checkYishui, ncc: checkNcc };
  const fns = only && only.length ? only.map(k => map[k]).filter(Boolean) : [checkDb, checkOa, checkYishui, checkNcc];
  const out = [];
  for (const fn of fns) out.push(await fn());
  return out;
}

module.exports = { runPrecheck, checkDb, checkOa, checkYishui, checkNcc };
