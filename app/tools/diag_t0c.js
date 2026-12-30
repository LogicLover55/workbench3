'use strict';
// 只读诊断：按票号形态分类统计命中情况（白名单 proId、去重取最新）
const { DatabaseSync } = require('node:sqlite');
const cfg = require('../backend/app/config').load();
const W = require('../backend/domain/rules/invoiceMatch').proIdWhitelist(cfg.rules, cfg);
const db = new DatabaseSync(require('node:path').join(__dirname, '..', 'db', 'test.db'), { readOnly: true });
const q = (s, ...a) => db.prepare(s).all(...a);
const t0 = q(`select id, invoice_no, total_cents from invoice where invoice_type='T0'`);
const cls = s => (s === '0' ? 'zero' : /^[0-9A-Za-z()（）\-_]+$/.test(s) ? 'ticket' : 'text');
const st = {};
for (const i of t0) {
  const c = cls(String(i.invoice_no || ''));
  const rows = q(`select id,pro_id,keep_no,inv_no,amount_tax_cents,fetched_at from yishui_invoice_line where (inv_no=? or keep_no=?) and amount_tax_cents=?`, i.invoice_no, i.invoice_no, i.total_cents).filter(r => W.has(String(r.pro_id)));
  const g = new Map(); for (const r of rows) { const k = [r.pro_id, r.keep_no || r.inv_no, r.amount_tax_cents].join('|'); if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
  let res = !rows.length ? 'none' : g.size > 1 ? 'multi_after_dedupe' : rows.length === 1 ? 'unique' : 'dup';
  if (res === 'dup') { const arr = [...g.values()][0].map(r => r.fetched_at).sort(); if (arr[arr.length - 1] === arr[arr.length - 2]) res = 'dup_tie'; }
  st[c] = st[c] || {}; st[c][res] = (st[c][res] || 0) + 1;
}
console.log(JSON.stringify(st));
