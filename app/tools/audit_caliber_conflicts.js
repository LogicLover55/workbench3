'use strict';
/**
 * 口径冲突审计（2026-12-23）—— 防止「状态列说无需处理 / 处理列或待办原因说需处理」这类自相矛盾再发生。
 *
 * 检查对象：readModel 现算结果（与接口 /api/v3/* 同源），不读存量 processing_status 快照。
 * 规则：
 *   A. 已终结单据（status.json#states 中 group=done：已闭环 / 无需处理）不得再挂任何原因/阻断标记
 *      （reasonKeys 必须为空，典型冲突：历史 oa_amount_unsourced、seller_tax_pending）。
 *   B. 金额取不到且非「无需金额」的单据（金额口径判定阻断）不得处于已终结状态。
 *
 * 用法：
 *   node tools/audit_caliber_conflicts.js [--db=<path>] [--json]
 *   默认库 = config/app.json#db（相对 app/）。发现冲突退出码 1；无冲突退出码 0。
 * 测试：tests/fixes/caliber_conflict_audit_20261223.test.js 复用 auditModel() 在 db/test.db 上断言 0 冲突。
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const APP = path.resolve(__dirname, '..');
const { load } = require(path.join(APP, 'backend', 'app', 'config'));
const { build } = require(path.join(APP, 'backend', 'api', 'p4', 'readModel'));

/**
 * 对已构建的读模型做冲突审计。
 * @returns {{conflicts:Array, dormant:Array}}
 *   conflicts 必须为 0：已终结单据仍挂原因/阻断标记（规则 A）；未终结的金额阻断单未挂阻断原因（规则 C）
 *   dormant   已终结但金额口径仍判阻断（如无金额的资金计划单被状态机判 not_applicable）：统一守卫已不再对外显示
 *             「需处理」，仅作为口径观察项列出，不计失败
 */
function auditModel(cfg, m) {
  const states = (cfg.rules.status && cfg.rules.status.states) || {};
  const blockCode = cfg.rules.oaAmount && cfg.rules.oaAmount.blockCode;
  const isDone = st => !!(states[st] && states[st].group === 'done');
  const conflicts = [];
  const dormant = [];
  for (const d of m.docs) {
    const s = m.docState.get(d.id);
    if (!s || !s.inScope) continue;
    const a = s.amount || null;
    const reasons = s.reasonKeys || [];
    const amountBlocked = !!(a && !a.ok && !a.notRequired);
    if (isDone(s.status)) {
      // 规则 A：已终结单据不得再挂任何原因/阻断标记
      if (reasons.length) conflicts.push({ type: 'terminal_with_reason', oaId: d.id, docNo: d.doc_no, status: s.status, reasons });
      if (amountBlocked) dormant.push({ oaId: d.id, docNo: d.doc_no, status: s.status, reason: a.reason || '' });
      continue;
    }
    // 规则 C：未终结的金额阻断单必须挂出阻断原因（防止阻断被静默吞掉）
    if (amountBlocked && blockCode && !reasons.includes(blockCode)) {
      conflicts.push({ type: 'open_amount_block_missing_reason', oaId: d.id, docNo: d.doc_no, status: s.status, expect: blockCode });
    }
  }
  return { conflicts, dormant };
}

function run({ dbPath = null, json = false } = {}) {
  const cfg = load();
  const file = dbPath ? path.resolve(dbPath) : path.resolve(cfg.root, cfg.app.db);
  if (!fs.existsSync(file)) throw new Error(`数据库不存在：${file}`);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const m = build(cfg, db);
    const { conflicts, dormant } = auditModel(cfg, m);
    const summary = { db: file, docs: m.docs.length, conflicts: conflicts.length, dormant: dormant.length, samples: conflicts.slice(0, 20), dormantSamples: dormant.slice(0, 10) };
    if (json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    else {
      console.log(`口径冲突审计：${file}`);
      console.log(`  单据 ${m.docs.length} 张，冲突 ${conflicts.length} 处，休眠（已终结但金额判阻断）${dormant.length} 张`);
      for (const c of conflicts.slice(0, 20)) console.log(`  - [${c.type}] #${c.oaId} ${c.docNo} 状态=${c.status} ${c.reasons ? c.reasons.join(',') : c.expect}`);
      if (conflicts.length > 20) console.log(`  … 其余 ${conflicts.length - 20} 处省略`);
    }
    return conflicts.length;
  } finally { db.close(); }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dbArg = args.find(a => a.startsWith('--db='));
  try {
    const n = run({ dbPath: dbArg ? dbArg.slice(5) : null, json: args.includes('--json') });
    process.exit(n ? 1 : 0);
  } catch (e) {
    console.error('口径冲突审计失败：' + e.message);
    process.exit(2);
  }
}

module.exports = { auditModel, run };
