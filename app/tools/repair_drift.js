'use strict';
/**
 * 漂移修复变更单（2026-12-16 收口）：把「发现派生漂移 → 手工跑 recalc → 复查」固化成可重放、带审计的一步工具。
 *
 * 为什么不是一次性脚本（审计结论）：数据修正代码散落、无 dry-run、无备份、无后置断言、无审计。
 * 本工具四件事写死：
 *   ① 默认 dry-run：只列漂移单据与建议动作，不写库；
 *   ② --apply 前先 VACUUM INTO 备份（同库目录 <库名>_backup_<ts>_repair_drift.db）；
 *   ③ 调既有 sync.recalc({docIds, apply:true, resolveExceptions:true}) 落库（与界面重算同一实现）；
 *   ④ 后置断言：重算后立刻再跑一致性质检，必须 0 漂移才算成功；并写 operation_log 留痕。
 *
 * 用法（在 FinanceWorkbench/app 下；默认只读打开 config/app.json#app.db = data/live.db）：
 *   bin/node.exe --disable-warning=ExperimentalWarning tools/repair_drift.js            # 只看不写
 *   bin/node.exe --disable-warning=ExperimentalWarning tools/repair_drift.js --apply    # 备份+重算+复检+留痕
 *   WB3_DB=db/test.db ... tools/repair_drift.js --apply
 */
const fs = require('node:fs');
const path = require('node:path');
const check = require('./consistency_check');

const ALL_SAMPLES = 100000;

function nowStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 从质检报告收集涉及的单据 id（全量，不截断）；返回 { docIds, unresolved } */
function collectDocIds(rep) {
  const ids = new Set(); const unresolved = [];
  const take = (x, kind) => {
    if (x && x.oaId != null && Number.isInteger(Number(x.oaId)) && Number(x.oaId) > 0) ids.add(Number(x.oaId));
    else unresolved.push({ kind, x });
  };
  for (const k of ['status', 'nextAction', 'needFlags', 'exceptionsMissing', 'exceptionsStale']) {
    for (const x of (rep.samples && rep.samples[k]) || []) take(x, k);
  }
  return { docIds: [...ids].sort((a, b) => a - b), unresolved };
}

function dbFileOf(cfg) {
  return path.resolve(cfg.root, process.env.WB3_DB || cfg.app.db);
}

function backupDb(file, stamp) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.dirname(file);
  const base = path.basename(file, '.db');
  const target = path.join(dir, `${base}_backup_${stamp}_repair_drift.db`);
  const ro = new DatabaseSync(file, { readOnly: true });
  try {
    const sqlPath = target.replace(/\\/g, '/').replace(/'/g, "''");
    ro.exec(`VACUUM INTO '${sqlPath}'`);
  } finally { try { ro.close(); } catch (_) {} }
  if (!fs.existsSync(target)) throw new Error(`备份未生成：${target}`);
  return target;
}

function logOperation(cfg, { before, after, docIds, backup }) {
  const dbm = require('../backend/repo/db');
  const db = dbm.open(cfg, { write: true });
  try {
    db.prepare(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at)
      VALUES (?,?,?,?,?,?,datetime('now','localtime'))`).run(
      'repair.consistency_recalc', 'system', 'consistency_check',
      JSON.stringify({ driftCount: before.driftCount, counts: before.counts, docIds }),
      JSON.stringify({ ok: after.ok, driftCount: after.driftCount, counts: after.counts, backup: path.basename(backup || '') }),
      'repair-tool',
    );
  } finally { try { db.close(); } catch (_) {} }
}

/** 只看不写 */
function plan() {
  const before = check.runCheck({ samples: ALL_SAMPLES });
  if (before.ok) return { ok: true, driftCount: 0, docIds: [], before };
  const { docIds, unresolved } = collectDocIds(before);
  return { ok: false, driftCount: before.driftCount, docIds, unresolved, before };
}

/** 执行修复（备份 → recalc → 复检 → 留痕） */
function apply() {
  const before = check.runCheck({ samples: ALL_SAMPLES });
  if (before.ok) return { ok: true, driftCount: 0, fixed: 0, docIds: [], before, after: before };
  const { docIds, unresolved } = collectDocIds(before);
  if (!docIds.length) {
    return { ok: false, error: '漂移项没有可定位的 oaId，无法自动重算（需人工核对）', unresolved, before };
  }
  const { cfg } = require('../backend/localwrite/_core');
  const cfgObj = typeof cfg === 'function' ? cfg() : cfg;
  const file = dbFileOf(cfgObj);
  const backup = backupDb(file, nowStamp());
  const sync = require('../backend/localwrite/sync');
  const recalc = sync.recalc({ docIds, apply: true, resolveExceptions: true });
  const after = check.runCheck({ samples: ALL_SAMPLES });
  logOperation(cfgObj, { before, after, docIds, backup });
  return {
    ok: after.ok,
    fixed: docIds.length,
    docIds,
    unresolved,
    backup,
    recalc: { docs: recalc.docs, changed: recalc.changed, byStatus: recalc.byStatus },
    before,
    after,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('用法：tools/repair_drift.js [--apply] [--json]');
      console.log('默认 dry-run 只列漂移；--apply 先 VACUUM INTO 备份，再 recalc(apply)，最后复检并写 operation_log。');
      process.exit(0);
    }
    const wantJson = args.includes('--json');
    const r = args.includes('--apply') ? apply() : plan();
    if (wantJson) {
      console.log(JSON.stringify({
        ok: r.ok, mode: args.includes('--apply') ? 'apply' : 'dry-run',
        driftCount: r.driftCount, docIds: r.docIds, fixed: r.fixed, backup: r.backup,
        beforeCounts: r.before && r.before.counts, afterCounts: r.after && r.after.counts,
        unresolved: r.unresolved, error: r.error || null,
      }, null, 2));
    } else if (r.error) {
      console.log(`修复中止：${r.error}`);
    } else if (r.driftCount === 0) {
      console.log('一致性 OK：没有需要修复的漂移（未写任何东西）。');
    } else if (!args.includes('--apply')) {
      console.log(`发现 ${r.driftCount} 处派生漂移，涉及 ${r.docIds.length} 张单：${r.docIds.join(', ')}`);
      if (r.unresolved && r.unresolved.length) console.log(`另有 ${r.unresolved.length} 项无法定位 oaId，需人工核对。`);
      console.log('当前为 dry-run，未写库。加 --apply 执行：备份 → recalc → 复检 → 留痕。');
    } else if (r.ok) {
      console.log(`已修复：${r.fixed} 张单重算落库（状态变化 ${r.recalc.changed} 张），复检 0 漂移。`);
      console.log(`备份：${r.backup}`);
    } else {
      console.log(`修复后复检仍有 ${r.after.driftCount} 处漂移，请查看 consistency_check 报告。`);
      console.log(`备份：${r.backup}`);
    }
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    console.error(`repair_drift 运行失败：${e && e.stack ? e.stack : e}`);
    process.exitCode = 2;
  }
}

module.exports = { plan, apply, collectDocIds };
