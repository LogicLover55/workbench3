'use strict';
// 只读诊断：T0 转人工的两类（缺 proId 9015 / 多候选 94）在 2.1 数据里能否自动定位
const { DatabaseSync } = require('node:sqlite');
const cfg = require('../backend/app/config').load();
const inScope = require('../backend/domain/rules/invoiceMatch').proIdWhitelist(cfg.rules, cfg);
const db = new DatabaseSync(require('node:path').join(__dirname, '..', 'db', 'test.db'), { readOnly: true });
const q = (s, ...a) => db.prepare(s).all(...a);
const one = (s, ...a) => db.prepare(s).get(...a);

const cols = t => q(`pragma table_info(${t})`).map(c => c.name);
console.log('invoice cols:', cols('invoice').join(','));
console.log('ys_line cols:', cols('yishui_invoice_line').join(','));

const t0 = q(`select * from invoice where invoice_type='T0'`);
console.log('T0 invoices', t0.length);

const out = { direct_source_id: 0, by_no_amount_single_inscope_pro: 0, by_no_amount_multi_same_pro: 0, by_no_amount_multi_pro: 0, by_no_none: 0, dup_same_key: 0, linked_oa_or_voucher: 0, samples: {} };
const push = (k, v) => { (out.samples[k] = out.samples[k] || []).length < 5 && out.samples[k].push(v); };
for (const inv of t0) {
  const linked = one(`select (select count(*) from oa_invoice_relation where invoice_id=?)+(select count(*) from invoice_voucher_relation where invoice_id=?) n`, inv.id, inv.id).n;
  if (linked) out.linked_oa_or_voucher++;
  const direct = q(`select * from yishui_invoice_line where source_invoice_id=?`, inv.id);
  if (direct.length) out.direct_source_id++;
  const c = q(`select id,pro_id,keep_no,amount_tax_cents,fetched_at,book,book_period,book_no from yishui_invoice_line where (inv_no=? or keep_no=?) and amount_tax_cents=?`, inv.invoice_no, inv.invoice_no, inv.total_cents);
  const cs = c.filter(r => inScope.has(String(r.pro_id)));
  const pros = [...new Set(cs.map(r => String(r.pro_id)))];
  const keys = new Set(cs.map(r => [r.pro_id, r.keep_no, r.amount_tax_cents].join('|')));
  if (!cs.length) { out.by_no_none++; if (!linked) push('none', { no: inv.invoice_no, total: inv.total_cents, allPro: c.map(r => r.pro_id) }); }
  else if (cs.length === 1) out.by_no_amount_single_inscope_pro++;
  else if (pros.length === 1) { out.by_no_amount_multi_same_pro++; if (keys.size === 1) { out.dup_same_key++; push('dup', { no: inv.invoice_no, rows: cs.map(r => [r.id, r.fetched_at, r.book_period, r.book_no]) }); } }
  else { out.by_no_amount_multi_pro++; push('multipro', { no: inv.invoice_no, pros }); }
}
console.log(JSON.stringify(out, null, 1));
