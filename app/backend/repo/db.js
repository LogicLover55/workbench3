'use strict';
// SQLite 访问：默认只读；v3_ 前缀表由 3.0 自己的有序迁移管理
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

function open(cfg, { write = false } = {}) {
  const file = path.resolve(cfg.root, process.env.WB3_DB || cfg.app.db);
  if (!fs.existsSync(file)) throw new Error(`数据库不存在：${file}`);
  // 生产库识别：新结构下是 FinanceWorkbench/data/live.db；兼容旧结构命名 workbench2/db/wb21.db
  // （迁移期两种路径都可能出现，谁匹配上谁就按生产库对待，不依赖某一个具体目录名单独生效）。
  // 2026-12-02 用户裁决：2.1已彻底停机，3.0正式接管外部写，放开此前"生产库只读、禁止写模式打开"的
  // P5并行期保险（那条规则的前提——2.1独占外部写权限——已不成立）。isProd 标识位仍保留，供日志/
  // 只读模式默认值等场景使用，但不再因为是生产库就强制拒绝写模式。
  const isProd = /[\\/]data[\\/]live\.db$/i.test(file) || /workbench2[\\/]db[\\/]wb21\.db$/i.test(file);
  // 2026-12-02：readOnly 不再因 isProd 被强制置 true——否则即使去掉了上面的写保护异常，
  // DatabaseSync 本身仍会以只读句柄打开，真正的 INSERT/UPDATE 到 SQLite 层照样失败，等于没放开。
  // 现在完全按调用方传入的 write 参数和 cfg.app.dbReadOnly 配置决定，isProd 只做标识，不再参与判断。
  const readOnly = !write && cfg.app.dbReadOnly;
  const db = new DatabaseSync(file, { readOnly });
  db.exec(`PRAGMA busy_timeout=${cfg.app.busyTimeoutMs | 0}`);
  db.file = file; db.readOnlyMode = readOnly; db.isProd = isProd;
  return db;
}

/** 有序迁移：db/migrations/NNNN_name.sql，只允许创建 v3_ 表，校验和防篡改 */
function migrate(cfg) {
  const db = open(cfg, { write: true });
  db.exec(`CREATE TABLE IF NOT EXISTS v3_schema_migration(version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const dir = path.join(cfg.root, 'db', 'migrations');
  const files = fs.readdirSync(dir).filter(f => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();
  const done = new Map(db.prepare('SELECT version, checksum FROM v3_schema_migration').all().map(r => [r.version, r.checksum]));
  const applied = [];
  for (const f of files) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    const sum = crypto.createHash('sha256').update(sql).digest('hex');
    const v = f.slice(0, 4);
    if (done.has(v)) { if (done.get(v) !== sum) throw new Error(`迁移 ${f} 已执行但内容被修改`); continue; }
    const bad = checkV3Only(sql);
    if (bad) throw new Error(`迁移 ${f} 只允许操作 v3_ 前缀对象，发现：${bad}`);
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO v3_schema_migration VALUES (?,?,datetime(\'now\',\'localtime\'))').run(v, sum);
      db.exec('COMMIT'); applied.push(f);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  rebuildInvoiceView(db);
  ensureOperationLogBatch(db);
  ensureJobRunStatuses(db);
  db.close();
  return applied;
}

/**
 * 2026-12-21 B5：operation_log 增加 batch_id / batch_summary 两列（一次批量 = 1 条主日志 + 明细）。
 * operation_log 是 2.1 基表，不归 v3_ 迁移管（migrate 只允许 v3_ 前缀），所以在迁移末尾做幂等补列；
 * 旧库/旧测试库没有这两列时也能正常继续。
 */
function ensureOperationLogBatch(db) {
  try {
    const cols = db.prepare('PRAGMA table_info(operation_log)').all().map(c => c.name);
    if (!cols.length) return;
    if (!cols.includes('batch_id')) db.exec('ALTER TABLE operation_log ADD COLUMN batch_id TEXT');
    if (!cols.includes('batch_summary')) db.exec('ALTER TABLE operation_log ADD COLUMN batch_summary TEXT');
  } catch (e) { /* 补列失败不阻断启动；logOperation 会退回旧写法 */ }
}

/**
 * 2026-12-24：job_run.status 的 CHECK 约束放宽，补上 'partial' / 'blocked'。
 *
 * 事故：2026-12-20 阶段 0 起 daily_sync / ncc_seq_sync 会返回 partial（有源成功有源失败）或
 * blocked（环境未就绪，不算失败不重试），但 job_run 是 2.1 基表，CHECK 仍是
 * ('running','ok','failed','skipped')。调度器 finishRun 写 partial/blocked 时被约束拒绝，
 * 异常又被 catch 记成 failed —— 12-24 09:15~09:19 三次 daily_sync 全部「内部错误：
 * CHECK constraint failed」，blocked/partial 语义丢失、退避也按 failed 重试。
 *
 * job_run 不是 v3_ 表，migrate 的 SQL 迁移只允许 v3_ 对象，所以在这里做幂等重建：
 * SQLite 改不了 CHECK，只能建新表 → 拷贝 → 删旧表 → 改名（保留原 id / 索引 / 自增序列）。
 * 已含 partial/blocked 的库直接返回，不重复重建。
 */
const JOB_RUN_STATUSES = ['running', 'ok', 'failed', 'skipped', 'partial', 'blocked'];
function ensureJobRunStatuses(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='job_run'").get();
  if (!row || !row.sql) return;                 // 没有 job_run 的库（最小测试库）不动
  if (/'partial'/.test(row.sql) && /'blocked'/.test(row.sql)) return;
  const foreignKeys = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  if (foreignKeys) db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (e) {
    if (foreignKeys) db.exec('PRAGMA foreign_keys=ON');
    throw e;
  }
  try {
    // 只重建已知的旧表。不能静默丢掉私有列或无法由 CREATE INDEX 还原的约束。
    const fields = new Set(['id', 'job_key', 'trigger', 'status', 'started_at', 'finished_at', 'detail_json']);
    const extra = db.prepare('PRAGMA table_xinfo(job_run)').all().filter(c => !fields.has(c.name));
    if (extra.length) throw new Error('job_run 含未登记列，需先核对迁移：' + extra.map(c => c.name).join(', '));
    const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='job_run' AND type IN ('index','trigger') ORDER BY rowid").all();
    if (objects.some(o => !o.sql) || db.prepare('PRAGMA foreign_key_list(job_run)').get()) {
      throw new Error('job_run 含额外约束，需先核对迁移');
    }
    const seq = db.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get()
      ? db.prepare("SELECT seq FROM sqlite_sequence WHERE name='job_run'").get()?.seq : null;
    const view = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='v3_job_run'").get();
    if (view) db.exec('DROP VIEW IF EXISTS v3_job_run');
    db.exec(`CREATE TABLE job_run_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key     TEXT NOT NULL,
  trigger     TEXT NOT NULL DEFAULT 'schedule',
  status      TEXT NOT NULL DEFAULT 'running'
              CHECK (status IN (${JOB_RUN_STATUSES.map(s => `'${s}'`).join(',')})),
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  detail_json TEXT
)`);
    db.exec(`INSERT INTO job_run_new (id, job_key, trigger, status, started_at, finished_at, detail_json)
             SELECT id, job_key, trigger, status, started_at, finished_at, detail_json FROM job_run`);
    db.exec('DROP TABLE job_run');
    db.exec('ALTER TABLE job_run_new RENAME TO job_run');
    for (const obj of objects) db.exec(obj.sql);
    db.exec('CREATE INDEX IF NOT EXISTS idx_jobrun ON job_run(job_key, started_at)');
    if (view) db.exec(view.sql);
    else db.exec('CREATE VIEW IF NOT EXISTS v3_job_run AS SELECT * FROM job_run');
    if (seq != null) {
      db.prepare("UPDATE sqlite_sequence SET seq=MAX(seq, ?) WHERE name='job_run'").run(seq);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    if (foreignKeys) db.exec('PRAGMA foreign_keys=ON');
  }
}

/** 返回第一个非 v3_ 前缀的对象名（表/索引/视图/触发器及 ON 目标表），全部合规返回 null */
function checkV3Only(sql) {
  const s = sql.replace(/--[^\n]*/g, '');
  const re = /\b(CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["`]?(\w+)["`]?(?:[^;]*?\bON\s+["`]?(\w+))?/gi;
  let m;
  while ((m = re.exec(s))) {
    for (const name of [m[3], m[4]]) if (name && !/^v3_/i.test(name)) return name;
  }
  const ins = s.match(/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+["`]?(\w+)/i);
  if (ins && !/^v3_/i.test(ins[1])) return ins[1];
  return null;
}

/**
 * P6 修复：v3_invoice 视图按 invoice 基表当前实际列动态重建，不走 checksum 迁移文件
 * （同一份静态 SQL 无法同时适配"基表没有 passenger/tax_rate"和"基表已有"两种库结构，
 *  若用 i.* 展开再拼接 v3_invoice_ext 的同名列，基表已有这两列时会被扩展表的空值覆盖）。
 * 每次 migrate() 都幂等重建：基表已有该列就优先取基表值，v3_invoice_ext 仅在基表为 NULL 时兜底；
 * 基表没有该列（如 test.db）则维持只从 v3_invoice_ext 取，与 0004 迁移前的行为一致。
 */
function rebuildInvoiceView(db) {
  const cols = db.prepare('PRAGMA table_info(invoice)').all().map(c => c.name);
  if (!cols.length) return; // invoice 表不存在时不处理（不应发生，容错跳过）
  const baseCols = cols.filter(c => c !== 'passenger' && c !== 'tax_rate').map(c => `i.${c}`);
  const passengerExpr = cols.includes('passenger') ? 'COALESCE(i.passenger, v3_invoice_ext.passenger)' : 'v3_invoice_ext.passenger';
  const taxRateExpr = cols.includes('tax_rate') ? 'COALESCE(i.tax_rate, v3_invoice_ext.tax_rate)' : 'v3_invoice_ext.tax_rate';
  db.exec('DROP VIEW IF EXISTS v3_invoice');
  db.exec(`CREATE VIEW v3_invoice AS SELECT ${baseCols.join(', ')}, ${passengerExpr} AS passenger, ${taxRateExpr} AS tax_rate FROM invoice i LEFT JOIN v3_invoice_ext ON v3_invoice_ext.invoice_id = i.id`);
}

module.exports = { open, migrate, checkV3Only, ensureJobRunStatuses };
