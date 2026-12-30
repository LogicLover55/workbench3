#!/usr/bin/env node
/**
 * 一次性回填：把 2.1 抓过的票面地址（tmp/ys_file_map.json）灌进 3.0 的 v3_invoice_face。
 *
 * 背景：票面原件地址在易税 goodsList 返回行的 orgPath 里（OSS 公网可直下、无需 token）。
 * 2.1 为「打印上交清单带票面」抓过一份 575 张的映射，存在 workbench2/tmp/ys_file_map.json；
 * 3.0 从来没有这一层，铁路电子客票的乘车人（passenger）也就无从提取。
 *
 * 口径：
 *   - 按 invoice_no 映射（3.0 中该票号必须唯一）
 *   - 只填空：v3_invoice_face 已有 face_url 的行一律不动
 *   - orgPath 为 notExist 占位 / 空的跳过
 *   - 本工具只补历史；今后新票由每日同步（localwrite/invoice_ext.js）自动记地址
 *
 * 用法：
 *   node tools/backfill_face_url_from_21.js            # 干跑
 *   node tools/backfill_face_url_from_21.js --apply    # 先 VACUUM INTO 备份，再写
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const dbm = require('../backend/repo/db');
const { cfg } = require('../backend/localwrite/_core');

const APP = cfg().root;
const LIVE = path.resolve(APP, '..', 'data', 'live.db');
const MAP21 = path.join(APP, '..', '..', 'workbench2', 'tmp', 'ys_file_map.json');
const APPLY = process.argv.includes('--apply');
const stamp = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; })();
const nowStr = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; })();

const kindOf = url => {
  const u = String(url || '').toLowerCase().split('?')[0];
  if (/\.pdf$/.test(u)) return 'pdf';
  if (/\.(jpg|jpeg|png)$/.test(u)) return 'jpg';
  if (/\.ofd$/.test(u)) return 'ofd';
  return 'unknown';
};

migrate_();
function migrate_() {
  const applied = dbm.migrate(cfg());
  if (applied.length) console.log(`迁移已应用：${applied.join(', ')}`);
}

if (!fs.existsSync(MAP21)) { console.error(`找不到 2.1 票面映射：${MAP21}`); process.exit(2); }
const list = JSON.parse(fs.readFileSync(MAP21, 'utf8'));
const good = list.filter(x => x && x.no && x.org && !/notExist/i.test(String(x.org)));
console.log(`2.1 票面映射 ${list.length} 条，其中有有效地址 ${good.length} 条`);

if (APPLY) {
  const backup = path.join(APP, '..', 'data', `live_backup_${stamp}_face_url_backfill.db`);
  const bc = new DatabaseSync(LIVE, { readOnly: true });
  bc.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  bc.close();
  const sz = fs.statSync(backup).size;
  console.log(`已备份 → ${path.basename(backup)}（${(sz / 1048576).toFixed(1)} MB）`);
  if (sz < 1024 * 1024) { console.error('备份异常偏小，中止'); process.exit(3); }
}

const db = dbm.open(cfg(), { write: true });
db.exec('PRAGMA busy_timeout = 20000');

const byNo = new Map();
for (let i = 0; i < good.length; i += 300) {
  const chunk = good.slice(i, i + 300).map(x => String(x.no));
  const ph = chunk.map(() => '?').join(',');
  for (const r of db.prepare(`SELECT i.id, i.invoice_no, f.face_url
      FROM invoice i LEFT JOIN v3_invoice_face f ON f.invoice_id=i.id
      WHERE i.invoice_no IN (${ph})`).all(...chunk)) {
    if (!byNo.has(r.invoice_no)) byNo.set(r.invoice_no, []);
    byNo.get(r.invoice_no).push(r);
  }
}

const plan = [], dup = [], notFound = [];
for (const x of good) {
  const cands = byNo.get(String(x.no)) || [];
  if (!cands.length) { notFound.push(x.no); continue; }
  if (cands.length > 1) { dup.push(x.no); continue; }
  const c = cands[0];
  if (c.face_url && String(c.face_url).trim()) continue;    // 只填空
  plan.push({ id: c.id, no: x.no, org: String(x.org), thumb: x.thumb || null });
}
console.log(`计划写入 ${plan.length} 行｜3.0 无此票号 ${notFound.length}｜同号多行 ${dup.length}`);

if (!APPLY) {
  console.log('样例:', JSON.stringify(plan.slice(0, 3).map(p => ({ no: p.no, kind: kindOf(p.org), url: p.org.slice(0, 80) }))));
  console.log(`现有 v3_invoice_face 行数: ${db.prepare('SELECT COUNT(*) n FROM v3_invoice_face').get().n}`);
  db.close(); process.exit(0);
}

const ins = db.prepare(`INSERT INTO v3_invoice_face (invoice_id, face_url, face_kind, thumb_url, source, fetched_at)
  VALUES (?,?,?,?,?,?)
  ON CONFLICT(invoice_id) DO UPDATE SET face_url=excluded.face_url, face_kind=excluded.face_kind,
    thumb_url=excluded.thumb_url, source=excluded.source, fetched_at=excluded.fetched_at
  WHERE IFNULL(TRIM(v3_invoice_face.face_url),'') = ''`);
db.exec('BEGIN IMMEDIATE');
try {
  for (const p of plan) ins.run(p.id, p.org, kindOf(p.org), p.thumb, 'workbench2/ys_file_map', nowStr);
  db.prepare(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at)
    VALUES (?,?,?,?,?,?,?)`).run(
    'v3_invoice_face_backfill_from_21', 'v3_invoice_face', 'batch',
    JSON.stringify({ source: 'workbench2/tmp/ys_file_map.json', total: list.length }),
    JSON.stringify({ written: plan.length, not_found: notFound.length, dup: dup.length, mapped_by: 'invoice_no' }),
    'migrate-script', nowStr);
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
  db.close(); console.error('写入失败已回滚：', e.message); process.exit(5);
}

const st = db.prepare('SELECT COUNT(*) n FROM v3_invoice_face').get().n;
const pdf = db.prepare("SELECT COUNT(*) n FROM v3_invoice_face WHERE face_kind='pdf'").get().n;
console.log(`完成：v3_invoice_face ${st} 行（pdf ${pdf}）`);
db.close();
