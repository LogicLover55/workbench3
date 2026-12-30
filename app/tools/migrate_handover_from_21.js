#!/usr/bin/env node
/**
 * 一次性迁移：把 2.1（workbench2/db/wb21.db）「移交税务会计」批次记录搬到 3.0（data/live.db）。
 *
 * 背景：2.1 于 2026-12-01 10:25 跑过一批移交（batch_no=H20261201-1，214 张，note「12月1日已提交」），
 *       3.0 切换时人工层表 invoice_handover 没有随之搬过来，前端「发票中心 → 移交批次」为空。
 *
 * 映射口径：2.1 invoice.id 与 3.0 invoice.id 不同，按 invoice_no 映射（2.1 这批票 invoice_code 全为空）。
 *   迁移前已验证：214 个号码在 3.0 中均唯一，且销方名称 + 价税合计 + 税额逐张完全一致。
 *
 * 幂等：ON CONFLICT(invoice_id,batch_no) DO NOTHING，重复跑不会重复插入。
 * 保留原值：batch_no / handed_at / handed_by / note / created_at 全部沿用 2.1，不按今天重算批号。
 *
 * 用法：
 *   node tools/migrate_handover_from_21.js            # 干跑，只报告
 *   node tools/migrate_handover_from_21.js --apply    # 先 VACUUM INTO 备份，再写入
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

if (!fs.existsSync(W21)) { console.error('找不到 2.1 库：' + W21); process.exit(2); }
if (!fs.existsSync(LIVE)) { console.error('找不到 3.0 库：' + LIVE); process.exit(2); }

const src = new DatabaseSync(W21, { readOnly: true });
const rows = src.prepare(`
  SELECT h.invoice_id wid, h.batch_no, h.handed_at, h.handed_by, h.note, h.created_at,
         i.invoice_no no, i.seller_name seller, i.total_cents total, i.tax_cents tax
  FROM invoice_handover h JOIN invoice i ON i.id = h.invoice_id
  ORDER BY h.id`).all();
src.close();
console.log(`2.1 移交记录：${rows.length} 条`);
if (!rows.length) process.exit(0);

// 备份（正式写入前）
let backup = null;
if (APPLY) {
  backup = path.join(APP, '..', 'data', `live_backup_${stamp}_handover_sync.db`);
  const bc = new DatabaseSync(LIVE, { readOnly: true });
  bc.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  bc.close();
  const sz = fs.statSync(backup).size;
  console.log(`已备份 → ${path.basename(backup)}（${(sz / 1048576).toFixed(1)} MB）`);
  if (sz < 1024 * 1024) { console.error('备份文件异常偏小，中止'); process.exit(3); }
}

const db = new DatabaseSync(LIVE);
db.exec('PRAGMA busy_timeout = 20000');

// 号码 → 3.0 invoice（同时校验唯一性与票面一致性）
const nos = rows.map(r => r.no);
const ph = nos.map(() => '?').join(',');
const v3 = db.prepare(`SELECT id, invoice_no, seller_name, total_cents, tax_cents FROM invoice WHERE invoice_no IN (${ph})`).all(...nos);
const byNo = new Map();
for (const r of v3) { if (!byNo.has(r.invoice_no)) byNo.set(r.invoice_no, []); byNo.get(r.invoice_no).push(r); }

const plan = [];
const problems = [];
for (const r of rows) {
  const cands = byNo.get(r.no) || [];
  if (!cands.length) { problems.push({ no: r.no, why: '3.0 无此票号' }); continue; }
  if (cands.length > 1) { problems.push({ no: r.no, why: `3.0 同号 ${cands.length} 行，需人工定夺`, ids: cands.map(c => c.id) }); continue; }
  const c = cands[0];
  if (c.seller_name !== r.seller || c.total_cents !== r.total || c.tax_cents !== r.tax) {
    problems.push({ no: r.no, why: '票面不一致', w21: [r.seller, r.total, r.tax], v3: [c.seller_name, c.total_cents, c.tax_cents], v3id: c.id });
    continue;
  }
  plan.push({ ...r, v3id: c.id });
}
console.log(`可迁移 ${plan.length} 条，问题 ${problems.length} 条`);
if (problems.length) console.log(JSON.stringify(problems.slice(0, 20), null, 1));
if (problems.length) { console.error('存在问题行，中止（不写入）'); db.close(); process.exit(4); }

const before = db.prepare('SELECT COUNT(*) n FROM invoice_handover').get().n;
if (!APPLY) {
  const batches = db.prepare('SELECT batch_no, COUNT(*) n FROM invoice_handover GROUP BY batch_no').all();
  console.log('干跑：3.0 现有移交记录', before, '批次', JSON.stringify(batches));
  console.log('将插入的批次：', JSON.stringify([...new Set(plan.map(p => p.batch_no))]));
  db.close(); process.exit(0);
}

const nowStr = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; })();

let inserted = 0, skipped = 0;
db.exec('BEGIN IMMEDIATE');
try {
  const ins = db.prepare(`INSERT INTO invoice_handover (invoice_id,batch_no,handed_at,handed_by,note,created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(invoice_id,batch_no) DO NOTHING`);
  for (const p of plan) {
    const r = ins.run(p.v3id, p.batch_no, p.handed_at, p.handed_by, p.note, p.created_at);
    if (r.changes === 1) inserted++; else skipped++;
  }
  const batches = [...new Set(plan.map(p => p.batch_no))];
  const totalCents = plan.reduce((s, p) => s + (p.total || 0), 0);
  const taxCents = plan.reduce((s, p) => s + (p.tax || 0), 0);
  db.prepare(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at)
    VALUES (?,?,?,?,?,?,?)`).run(
    'invoice_handover_migrate_from_21', 'invoice_handover', batches.join(','),
    JSON.stringify({ source: 'workbench2/wb21.db', before_count: before }),
    JSON.stringify({ batches, inserted, skipped, totalCents, taxCents, mapped_by: 'invoice_no',
      src_batch: batches.map(b => ({ batch_no: b, handed_at: plan.find(p => p.batch_no === b).handed_at })) }),
    'migrate-script', nowStr,
  );
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
  db.close();
  console.error('写入失败，已回滚：', e.message);
  console.error('备份仍在：', backup);
  process.exit(5);
}

const after = db.prepare('SELECT COUNT(*) n FROM invoice_handover').get().n;
const chk = db.prepare(`SELECT batch_no, COUNT(*) n, SUM(1) z, SUM(i.total_cents) total, SUM(i.tax_cents) tax,
  MIN(h.handed_at) handed_at, MAX(h.note) note
  FROM invoice_handover h JOIN invoice i ON i.id=h.invoice_id GROUP BY batch_no ORDER BY batch_no`).all();
console.log(`\n写入完成：新增 ${inserted}，已存在跳过 ${skipped}；表内 ${before} → ${after}`);
console.log(JSON.stringify(chk, null, 1));
db.close();
