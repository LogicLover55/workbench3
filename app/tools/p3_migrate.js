'use strict';
/**
 * P3：对 db/test.db 执行 3.0 有序迁移（只建 v3_ 对象；守卫见 repo/db.js#checkV3Only），
 * 然后用 VACUUM INTO 生成 2.1 对比用的可写副本 db/test_v21.db（已存在则先删除再生成）。
 * 断言：目标库必须是 workbench3/db/test.db，绝不是 workbench2/db/wb21.db。
 * 用法：bin\node.exe tools\p3_migrate.js [--copy]
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('../backend/app/config').load();
const dbm = require('../backend/repo/db');

const TEST = path.resolve(cfg.root, 'db', 'test.db');
const COPY = path.resolve(cfg.root, 'db', 'test_v21.db');
const target = path.resolve(cfg.root, process.env.WB3_DB || cfg.app.db);
if (target !== TEST) { console.error(`中止：迁移目标不是 test.db（${target}）`); process.exit(2); }
if (/workbench2[\\/]db[\\/]wb21\.db$/i.test(target)) { console.error('中止：禁止对生产库迁移'); process.exit(2); }

const applied = dbm.migrate(cfg);
console.log('迁移完成：', applied.length ? applied.join(', ') : '（无新迁移）');
const ro = new DatabaseSync(TEST, { readOnly: true });
const views = ro.prepare("SELECT name FROM sqlite_master WHERE type='view' AND name LIKE 'v3_%' ORDER BY name").all().map(r => r.name);
console.log(`v3_ 视图 ${views.length} 个`);
const mig = ro.prepare('SELECT version, applied_at FROM v3_schema_migration ORDER BY version').all();
console.log('v3_schema_migration：', mig.map(m => `${m.version}@${m.applied_at}`).join(' '));

if (process.argv.includes('--copy')) {
  for (const f of [COPY, COPY + '-wal', COPY + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);
  ro.exec(`VACUUM INTO '${COPY.replace(/'/g, "''")}'`);
  console.log(`VACUUM INTO → ${path.relative(cfg.root, COPY)}（${fs.statSync(COPY).size} 字节）`);
}
ro.close();
