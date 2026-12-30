'use strict';
// 诊断（只读）：T0 三次修订前的数据摸底——空白/大小写差异、book_period 分布、明显无效票号
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(__dirname, '..', 'db', 'test.db'), { readOnly: true });
const all = (s, ...a) => db.prepare(s).all(...a);
const t0 = all("SELECT id, invoice_no, invoice_date, total_cents FROM invoice WHERE invoice_type='T0'");
const lines = all('SELECT id, inv_no, keep_no, pro_id, amount_tax_cents, book_period, billing_date, fetched_at FROM yishui_invoice_line');
const nz = v => String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase();
const tr = v => String(v == null ? '' : v).trim();
let normOnly = 0, trimHits = 0, wsInv = 0, wsInner = 0, caseDiff = 0;
const shortNos = {};
const bp = {};
for (const i of t0) {
  const raw = i.invoice_no == null ? '' : String(i.invoice_no);
  if (raw !== raw.trim()) wsInv++;
  if (/\s/.test(raw.trim())) wsInner++;
  if (tr(raw).length <= 2) shortNos[JSON.stringify(raw)] = (shortNos[JSON.stringify(raw)] || 0) + 1;
  const n1 = lines.filter(l => nz(l.inv_no) === nz(raw) && nz(raw) || nz(l.keep_no) === nz(raw) && nz(raw));
  const n2 = lines.filter(l => (tr(l.inv_no) === tr(raw) || tr(l.keep_no) === tr(raw)) && tr(raw));
  if (n1.length !== n2.length) { normOnly++; if (normOnly < 6) console.log('norm-only', JSON.stringify(raw), n1.map(l => [l.inv_no, l.keep_no])); }
  if (n2.length) trimHits++;
  for (const l of n2) { const k = l.book_period ? String(l.book_period).slice(0, 4) : '(空)'; bp[k] = (bp[k] || 0) + 1; }
}
const linesWs = lines.filter(l => (l.inv_no != null && String(l.inv_no) !== String(l.inv_no).trim()) || (l.keep_no != null && String(l.keep_no) !== String(l.keep_no).trim())).length;
const bpFmt = {}; for (const l of lines) { const v = l.book_period == null ? '(null)' : String(l.book_period).replace(/\d/g, '9'); bpFmt[v] = (bpFmt[v] || 0) + 1; }
const dFmt = {}; for (const i of t0) { const v = i.invoice_date == null ? '(null)' : String(i.invoice_date).replace(/\d/g, '9'); dFmt[v] = (dFmt[v] || 0) + 1; }
console.log(JSON.stringify({ t0: t0.length, wsInv, wsInner, normOnly, trimHits, linesWs, shortNos, bpYearOfHits: bp, bookPeriodFormats: bpFmt, invoiceDateFormats: dFmt }, null, 1));
