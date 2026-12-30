'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 审计仓储：抓取批次、原始报文、操作日志、异常
const { get, all, run } = require('../support/db');
const { sha1 } = require('../support/hash');
const { now } = require('../support/date');

// ---------------- fetch_run ----------------

function startRun({ sourceSystem, fetchType, rangeStart = null, rangeEnd = null }) {
  const res = run(
    `INSERT INTO fetch_run (source_system,fetch_type,range_start,range_end,status,started_at)
     VALUES (?,?,?,?, 'running', ?)`,
    [sourceSystem, fetchType, rangeStart, rangeEnd, now()]);
  return Number(res.lastInsertRowid);
}

function finishRun(runId, { status, total = 0, inserted = 0, updated = 0, failed = 0, error = null, detail = null }) {
  run(`UPDATE fetch_run SET status=?,total_count=?,inserted_count=?,updated_count=?,failed_count=?,
       error_message=?,detail_json=?,finished_at=? WHERE id=?`,
    [status, total, inserted, updated, failed, error, detail ? JSON.stringify(detail) : null, now(), runId]);
}

function recentRuns(limit = 20) {
  return all('SELECT * FROM fetch_run ORDER BY id DESC LIMIT ?', [limit]);
}

// ---------------- raw_source_record ----------------

/** 载入已有 <source_id>|<hash> 集合，用于避免重复写原始报文 */
function loadRawSeen(sourceSystem, sourceType) {
  const rows = all('SELECT source_id, payload_hash FROM raw_source_record WHERE source_system=? AND source_type=?',
    [sourceSystem, sourceType]);
  return new Set(rows.map(r => `${r.source_id}|${r.payload_hash}`));
}

/**
 * 批量写原始报文（按 source_id+hash 去重，只保留变化版本）。
 * @returns {{inserted:number, skipped:number}}
 */
function writeRaw({ sourceSystem, sourceType, items, runId = null, seen = null }) {
  const seenSet = seen || loadRawSeen(sourceSystem, sourceType);
  let inserted = 0, skipped = 0;
  for (const it of items) {
    const payload = JSON.stringify(it.payload);
    const h = sha1(payload);
    const key = `${it.sourceId}|${h}`;
    if (seenSet.has(key)) { skipped++; continue; }
    run(`INSERT INTO raw_source_record (source_system,source_type,source_id,fetch_run_id,payload_json,payload_hash,fetched_at)
         VALUES (?,?,?,?,?,?,?)`,
      [sourceSystem, sourceType, String(it.sourceId), runId, payload, h, now()]);
    seenSet.add(key);
    inserted++;
  }
  return { inserted, skipped };
}

// ---------------- operation_log ----------------

function logOperation({ operationType, objectType, objectId, before = null, after = null, operator = 'sync', batchId = null, batchSummary = null }) {
  // 2026-12-21 B5：批量操作带 batchId/batchSummary（列由 repo/db.js#migrate 幂等补）；旧库缺列时退回旧写法
  try {
    run(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at,batch_id,batch_summary)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      [operationType, objectType, String(objectId),
        before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, operator, now(),
        batchId || null, batchSummary ? (typeof batchSummary === 'string' ? batchSummary : JSON.stringify(batchSummary)) : null]);
  } catch (e) {
    run(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at)
         VALUES (?,?,?,?,?,?,?)`,
      [operationType, objectType, String(objectId),
        before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, operator, now()]);
  }
}

// ---------------- rule_execution_log ----------------

/**
 * 规则执行留痕：把"哪条规则、哪一版、用什么输入得出什么结论"落库。
 *
 * 设计意图（2026-11-01 补齐）：rules/*.js 是纯函数禁 IO，所以留痕必须由调用方写；
 * 但此前没有任何调用方写，导致 rule_execution_log 建表后长期 0 行，
 * 规则升级（如 cost-attr-v1 → v2）后无法回溯历史结论是哪版算的。
 *
 * 写入门槛（避免表膨胀）：只记录**产生或改变结论**的判定，不在每次查询时写。
 *   - 一次性批量判定（成本归属）→ 逐单写
 *   - 状态机重算 → 结论变化时已写 oa_status_history（含 ruleVersion），本表不再重复
 *
 * @param {object} p { objectType, objectId, ruleName, ruleVersion, input, output }
 */
function logRule({ objectType, objectId, ruleName, ruleVersion, input = null, output = null }) {
  run(`INSERT INTO rule_execution_log (object_type,object_id,rule_name,rule_version,input_json,output_json,executed_at)
       VALUES (?,?,?,?,?,?,?)`,
    [objectType, String(objectId), ruleName, String(ruleVersion),
      input ? JSON.stringify(input) : null, output ? JSON.stringify(output) : null, now()]);
}

function recentRules({ ruleName = null, limit = 50 } = {}) {
  return ruleName
    ? all('SELECT * FROM rule_execution_log WHERE rule_name=? ORDER BY id DESC LIMIT ?', [ruleName, limit])
    : all('SELECT * FROM rule_execution_log ORDER BY id DESC LIMIT ?', [limit]);
}

// ---------------- exception_item ----------------

/** 幂等写异常（dedupe_key 唯一）：已存在且原因未变时不写，避免每次重算都产生无谓写入 */
function upsertException({ type, objectType, objectId, reason, recommendedAction = null, dedupeKey = null }) {
  const dk = dedupeKey || `${type}|${objectType}|${objectId}`;
  const ex = get('SELECT id,status,reason,recommended_action FROM exception_item WHERE dedupe_key=?', [dk]);
  if (ex) {
    if (ex.status === 'resolved' || ex.status === 'ignored') return { id: ex.id, action: 'kept' };
    if (ex.reason === reason && ex.recommended_action === recommendedAction) {
      return { id: ex.id, action: 'unchanged' };
    }
    run('UPDATE exception_item SET reason=?, recommended_action=? WHERE id=?', [reason, recommendedAction, ex.id]);
    return { id: ex.id, action: 'updated' };
  }
  const res = run(`INSERT INTO exception_item
    (exception_type,object_type,object_id,reason,status,recommended_action,dedupe_key,created_at)
    VALUES (?,?,?,?, 'open', ?, ?, ?)`,
    [type, objectType, String(objectId), reason, recommendedAction, dk, now()]);
  return { id: Number(res.lastInsertRowid), action: 'created' };
}

function openExceptions(limit = 200) {
  return all(`SELECT * FROM exception_item WHERE status='open' ORDER BY id DESC LIMIT ?`, [limit]);
}

module.exports = {
  startRun, finishRun, recentRuns,
  loadRawSeen, writeRaw,
  logOperation,
  logRule, recentRules,
  upsertException, openExceptions,
};
