#!/usr/bin/env node
/**
 * 一次性回填：把 2.1 invoice.passenger / invoice.tax_rate 补进 3.0 的 v3_invoice_ext。
 *
 * 背景：3.0 的迁移守卫不允许对基表 invoice 做 ALTER，0020/0019 这两列改为落在扩展表
 * v3_invoice_ext（0004_invoice_ext.sql），由 v3_invoice 视图左连接出来。但 3.0 从没有任何
 * 流程写过这张表——2.1 里 passenger 41 行、tax_rate 608 行全是真值，3.0 里全是空。
 * 表现：未认证台账/移交批次明细里铁路航空票的销方显示不了「乘车人+车票」，税率列只能按金额反算。
 *
 * 口径：
 *   - 按 invoice_no 映射（3.0 中该票号必须唯一，且税额与本批一致才写）
 *   - 只填空，不覆盖：ext 里已有非空值一律不动
 *   - passenger 只补 2.1 非空的；tax_rate 同上
 *
 * 用法：
 *   node tools/backfill_invoice_ext_from_21.js            # 干跑
 *   node tools/backfill_invoice_ext_from_21.js --apply    # 先 VACUUM INTO 备份，再写
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const APP = path.resolve(__dirname, '..');
const LIVE = process.env.WB3_DB || path.join(APP, '..', 'data', 'live.db');
const W21 = path.join(APP, '..', '..', 'workbench2', 'db', 'wb21.db');
const APPLY = process.argv.includes('--apply');
const stamp = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; })();
const nowStr = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; })();

const src = new DatabaseSync(W21, { readOnly: true });
const rows = src.prepare(`SELECT id, invoice_no, passenger, tax_rate, tax_cents FROM invoice
  WHERE IFNULL(TRIM(passenger),'') <> '' OR tax_rate IS NOT NULL`).all();
src.close();
console.log(`2.1 有扩展字段的票：${rows.length} 行（passenger ${rows.filter(r => r.passenger && String(r.passenger).trim()).length} / tax_rate ${rows.filter(r => r.tax_rate != null).length}）`);

let backup = null;
if (APPLY) {
  backup = path.join(APP, '..', 'data', `live_backup_${stamp}_invoice_ext_backfill.db`);
  const bc = new DatabaseSync(LIVE, { readOnly: true });
  bc.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  bc.close();
  const sz = fs.statSync(backup).size;
  console.log(`已备份 → ${path.basename(backup)}（${(sz / 1048576).toFixed(1)} MB）`);
  if (sz < 1024 * 1024) { console.error('备份异常偏小，中止'); process.exit(3); }
}

const db = new DatabaseSync(LIVE);
db.exec('PRAGMA busy_timeout = 20000');

const nos = rows.map(r => r.invoice_no);
const ph = nos.map(() => '?').join(',');
const v3 = db.prepare(`SELECT i.id, i.invoice_no, i.tax_cents,
    e.invoice_id ext_id, e.passenger ext_passenger, e.tax_rate ext_tax_rate
  FROM invoice i LEFT JOIN v3_invoice_ext e ON e.invoice_id=i.id
  WHERE i.invoice_no IN (${ph})`).all(...nos);
const byNo = new Map();
for (const r of v3) { if (!byNo.has(r.invoice_no)) byNo.set(r.invoice_no, []); byNo.get(r.invoice_no).push(r); }

const inserts = [], updates = [], problems = [];
for (const r of rows) {
  const cands = byNo.get(r.invoice_no) || [];
  if (!cands.length) { problems.push({ no: r.invoice_no, why: '3.0 无此票号' }); continue; }
  if (cands.length > 1) { problems.push({ no: r.invoice_no, why: '3.0 同号多行' }); continue; }
  const c = cands[0];
  if (r.tax_cents != null && c.tax_cents !== r.tax_cents) { problems.push({ no: r.invoice_no, why: '税额不一致' }); continue; }
  const pax = (r.passenger && String(r.passenger).trim()) ? String(r.passenger).trim() : null;
  const tr = r.tax_rate == null ? null : r.tax_rate;
  const needPax = pax && !(c.ext_passenger && String(c.ext_passenger).trim());
  const needTr = tr != null && c.ext_tax_rate == null;
  if (!needPax && !needTr) continue;
  if (c.ext_id == null) inserts.push({ invoice_id: c.id, no: r.invoice_no, passenger: needPax ? pax : null, tax_rate: needTr ? tr : null });
  else updates.push({ invoice_id: c.id, no: r.invoice_no, passenger: needPax ? pax : null, tax_rate: needTr ? tr : null, cur: { passenger: c.ext_passenger, tax_rate: c.ext_tax_rate } });
}
console.log(`计划：新增 ${inserts.length} 行，更新 ${updates.length} 行，问题 ${problems.length} 行`);
if (problems.length) console.log(JSON.stringify(problems.slice(0, 10), null, 1));

if (!APPLY) {
  console.log('样例新增:', JSON.stringify(inserts.slice(0, 3)));
  console.log('样例更新:', JSON.stringify(updates.slice(0, 3)));
  console.log('现有 ext 行数:', db.prepare('SELECT COUNT(*) n FROM v3_invoice_ext').get().n);
  db.close(); process.exit(0);
}

db.exec('BEGIN IMMEDIATE');
try {
  const ins = db.prepare(`INSERT INTO v3_invoice_ext (invoice_id, passenger, tax_rate) VALUES (?,?,?)
    ON CONFLICT(invoice_id) DO UPDATE SET
      passenger = COALESCE(NULLIF(TRIM(IFNULL(v3_invoice_ext.passenger,'')),''), excluded.passenger),
      tax_rate  = COALESCE(v3_invoice_ext.tax_rate, excluded.tax_rate)`);
  for (const r of [...inserts, ...updates]) ins.run(r.invoice_id, r.passenger, r.tax_rate);
  db.prepare(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at)
    VALUES (?,?,?,?,?,?,?)`).run(
    'v3_invoice_ext_backfill_from_21', 'v3_invoice_ext', 'batch',
    JSON.stringify({ source: 'workbench2/wb21.db', ext_rows_before: 0 }),
    JSON.stringify({ inserted: inserts.length, updated: updates.length, passenger: inserts.concat(updates).filter(x => x.passenger).length, tax_rate: inserts.concat(updates).filter(x => x.tax_rate != null).length, mapped_by: 'invoice_no' }),
    'migrate-script', nowStr);
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
  db.close(); console.error('写入失败已回滚：', e.message); console.error('备份：', backup); process.exit(5);
}

const after = db.prepare(`SELECT COUNT(*) n FROM v3_invoice_ext`).get().n;
const paxN = db.prepare(`SELECT COUNT(*) n FROM v3_invoice_ext WHERE IFNULL(TRIM(passenger),'')<>''`).get().n;
const trN = db.prepare(`SELECT COUNT(*) n FROM v3_invoice_ext WHERE tax_rate IS NOT NULL`).get().n;
console.log(`完成：ext 行数 ${after}（passenger ${paxN} / tax_rate ${trN}）`);
db.close();
