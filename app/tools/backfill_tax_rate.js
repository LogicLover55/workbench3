#!/usr/bin/env node
/**
 * 全库补齐 v3_invoice_ext.tax_rate（票面税率，整数百分比）—— 2026-12-10
 *
 * 口径直接复用 backend/localwrite/invoice_ext.js#rateOf（与每日同步同一份实现，
 * 照 2.1 tools/backfill_tax_rate.js 的「税额/金额反算 + 吸附标准档 1/3/5/6/9/13，
 * 偏离超过 1.5 个点就取整」）。2.1 的票面标注表（rate_map.json）实测 210 条全是 null，
 * 等于当年就是全反算，所以这里不需要票面标注这一层。
 *
 * 只填空，不覆盖。每日同步会自动补新票（invoice_ext.fillFromSync），本工具用于
 * 历史补跑 / 手工补漏。
 *
 * 用法：
 *   node tools/backfill_tax_rate.js            # 干跑
 *   node tools/backfill_tax_rate.js --apply    # 先 VACUUM INTO 备份，再写
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const dbm = require('../backend/repo/db');
const { cfg, now, logOperation } = require('../backend/localwrite/_core');
const { rateOf } = require('../backend/localwrite/invoice_ext');

const APP = cfg().root;
const LIVE = path.resolve(APP, '..', 'data', 'live.db');
const APPLY = process.argv.includes('--apply');
const stamp = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; })();

if (APPLY) {
  const backup = path.join(APP, '..', 'data', `live_backup_${stamp}_tax_rate_backfill.db`);
  const bc = new DatabaseSync(LIVE, { readOnly: true });
  bc.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  bc.close();
  const sz = fs.statSync(backup).size;
  console.log(`已备份 → ${path.basename(backup)}（${(sz / 1048576).toFixed(1)} MB）`);
  if (sz < 1024 * 1024) { console.error('备份异常偏小，中止'); process.exit(3); }
}

const db = dbm.open(cfg(), { write: APPLY });
db.exec('PRAGMA busy_timeout = 20000');

const rows = db.prepare(`SELECT i.id, i.invoice_no, i.amount_cents, i.tax_cents, e.tax_rate ext_rate
  FROM invoice i LEFT JOIN v3_invoice_ext e ON e.invoice_id=i.id
  WHERE IFNULL(i.tax_cents,0) > 0 AND IFNULL(i.amount_cents,0) > 0
  ORDER BY i.id`).all();

let filled = 0, kept = 0;
const byRate = {};
const plan = [];
for (const r of rows) {
  if (r.ext_rate != null) { kept++; continue; }
  const rate = rateOf(r.amount_cents, r.tax_cents);
  if (rate == null) continue;
  plan.push({ id: r.id, no: r.invoice_no, rate });
  byRate[rate] = (byRate[rate] || 0) + 1;
}
console.log(`有税额的票 ${rows.length}｜已填 ${kept}｜待填 ${plan.length}｜分布 ${JSON.stringify(byRate)}`);

if (!APPLY) { console.log('样例:', JSON.stringify(plan.slice(0, 5))); db.close(); process.exit(0); }

const ins = db.prepare(`INSERT INTO v3_invoice_ext (invoice_id, passenger, tax_rate) VALUES (?, NULL, ?)
  ON CONFLICT(invoice_id) DO UPDATE SET tax_rate=excluded.tax_rate
  WHERE v3_invoice_ext.tax_rate IS NULL`);
db.exec('BEGIN IMMEDIATE');
try {
  for (const p of plan) { ins.run(p.id, p.rate); filled++; }
  if (filled) {
    logOperation(db, {
      operationType: 'v3_invoice_ext_tax_rate_backfill', objectType: 'v3_invoice_ext', objectId: 'batch',
      before: { missing: plan.length },
      after: { filled, by_rate: byRate, rule: 'tax/amount snapped to 1/3/5/6/9/13, >1.5pt keeps round' },
      operator: 'migrate-script',
    });
  }
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
  db.close(); console.error('写入失败已回滚：', e.message); process.exit(5);
}
const total = db.prepare('SELECT COUNT(*) n FROM v3_invoice_ext WHERE tax_rate IS NOT NULL').get().n;
console.log(`完成：填 ${filled} 张，tax_rate 非空共 ${total}`);
db.close();
