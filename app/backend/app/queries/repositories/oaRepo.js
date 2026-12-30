'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// OA 单据仓储：同步用的幂等 upsert
// 铁律（手册 §4.2）：只更新外部字段，人工字段（needs_invoice_final / processing_status）永不覆盖
const { get, run } = require('../support/db');
const { now } = require('../support/date');
const { sha1 } = require('../support/hash');

const EXTERNAL_FIELDS = ['docNo', 'processType', 'title', 'applicant', 'department', 'project',
  'amountCents', 'amountSource', 'businessDate', 'completedAt', 'needsInvoiceAuto', 'missingAction'];

function sourceHashOf(d) {
  const sub = {};
  for (const f of EXTERNAL_FIELDS) sub[f] = d[f] === undefined ? null : d[f];
  return sha1(sub);
}

/**
 * upsert 单据。返回 {inserted, updated, unchanged, amountChanged}
 */
function upsertDocs(docs) {
  let inserted = 0, updated = 0, unchanged = 0, amountChanged = 0;
  const ts = now();
  for (const d of docs) {
    const ex = get('SELECT id, source_hash, amount_cents, amount_source, needs_invoice_final, processing_status FROM oa_document WHERE fd_id=?', [d.fdId]);
    // 金额保护：本次解析不到金额时保留旧值，绝不把已有金额清空
    const keepAmount = !!ex && d.amountCents === null && ex.amount_cents !== null;
    const amt = keepAmount ? ex.amount_cents : d.amountCents;
    const amtSrc = keepAmount ? ex.amount_source : d.amountSource;
    // 哈希按「实际写入值」计算，否则保护后的单据会被判定为持续变化
    const h = sourceHashOf({ ...d, amountCents: amt, amountSource: amtSrc });

    if (!ex) {
      const res = run(`INSERT INTO oa_document
        (doc_no,fd_id,process_type,category_v1,title,applicant,department,project,
         amount_cents,amount_source,business_date,completed_at,
         needs_invoice_auto,missing_action,business_scope,processing_status,
         source_updated_at,source_hash,first_seen_at,last_seen_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'in_scope','new',?,?,?,?,?,?)`,
        [d.docNo, d.fdId, d.processType, d.categoryV1, d.title, d.applicant, d.department, d.project,
          amt, amtSrc, d.businessDate, d.completedAt,
          d.needsInvoiceAuto, d.missingAction, d.sourceUpdatedAt, h, ts, ts, ts, ts]);
      inserted++;
      continue;
    }
    if (ex.source_hash === h) {
      run('UPDATE oa_document SET last_seen_at=? WHERE id=?', [ts, ex.id]);
      unchanged++;
      continue;
    }
    if (ex.amount_cents !== null && amt !== null && ex.amount_cents !== amt) amountChanged++;
    run(`UPDATE oa_document SET doc_no=?,process_type=?,category_v1=?,title=?,applicant=?,department=?,
         project=?,amount_cents=?,amount_source=?,business_date=?,completed_at=?,needs_invoice_auto=?,
         missing_action=?,source_updated_at=?,source_hash=?,last_seen_at=?,updated_at=?
         WHERE id=?`,
      [d.docNo, d.processType, d.categoryV1, d.title, d.applicant, d.department, d.project,
        amt, amtSrc, d.businessDate, d.completedAt, d.needsInvoiceAuto,
        d.missingAction, d.sourceUpdatedAt, h, ts, ts, ex.id]);
    updated++;
  }
  return { inserted, updated, unchanged, amountChanged };
}

function byFdId(fdId) { return get('SELECT * FROM oa_document WHERE fd_id=?', [fdId]); }
function countInScope() { return get("SELECT COUNT(*) c FROM oa_document WHERE business_scope='in_scope'").c; }
function missingAmount() { return get('SELECT COUNT(*) c FROM oa_document WHERE amount_cents IS NULL').c; }

module.exports = { upsertDocs, byFdId, countInScope, missingAmount, sourceHashOf, EXTERNAL_FIELDS };
