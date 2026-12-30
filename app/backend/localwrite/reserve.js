'use strict';
/**
 * reserve.override / reserve.batch.void —— 备用金补足候选的人工处置、作废批次。
 * 等价移植：legacy/v2_workbench2/backend/services/reserveService.js#saveOverride / #voidBatch。
 *
 * override 的存储落点差异与 transfer.js 同理（见 db/migrations/0005_transfer_reserve_override.sql
 * 顶部注释）：2.1 写 workbench2/data/reserve_overrides.json，3.0 改落自己的 v3_reserve_override 表。
 * voidBatch 操作的是既有 reserve_batch / reserve_batch_item 表（2.1 同款表，ported 时已带过来），
 * 不涉及这层差异。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

/**
 * POST /api/reserve/override —— 候选状态覆写（凭证级或单据级）
 * body: { id, status?, docNo?, note?, reset?, apply }
 *   不传 docNo：对整张候选凭证的覆盖（status: skip|issued|pending）
 *   传 docNo：对该凭证下某一张挂靠单据的覆盖（通常用来把某张单据从「待补」里剔除）
 *   reset=true 且不传 docNo：清掉该候选的全部覆盖（候选级 + 其下所有单据级），等价 2.1 `delete ov[id]`
 *   reset=true 且传 docNo：只清该单据那一条覆盖
 */
function override({ body }) {
  const b = body || {};
  const id = String(b.id || '').trim();
  if (!id) throw err('BAD_REQUEST', '缺少候选 id');
  const docNo = b.docNo != null ? String(b.docNo).trim() : '';
  const apply = b.apply === true;

  return withWriteTx((db) => {
    if (b.reset === true) {
      let before;
      if (docNo) {
        before = db.prepare('SELECT * FROM v3_reserve_override WHERE candidate_id=? AND doc_no=?').get(id, docNo) || null;
      } else {
        before = db.prepare('SELECT * FROM v3_reserve_override WHERE candidate_id=?').all(id);
      }
      const preview = { id, docNo: docNo || null, apply, reset: true, before };
      if (!apply) return { ...preview, dryRun: true };
      if (docNo) db.prepare('DELETE FROM v3_reserve_override WHERE candidate_id=? AND doc_no=?').run(id, docNo);
      else db.prepare('DELETE FROM v3_reserve_override WHERE candidate_id=?').run(id);
      logOperation(db, { operationType: 'reserve_override_reset', objectType: 'reserve_override', objectId: `${id}${docNo ? '|' + docNo : ''}`, before, after: null, operator: b.operator || 'web' });
      return { ...preview, dryRun: false, ok: true };
    }

    if (!['skip', 'issued', 'pending'].includes(b.status)) throw err('BAD_REQUEST', '状态只能是 skip / issued / pending');
    const before = db.prepare('SELECT * FROM v3_reserve_override WHERE candidate_id=? AND doc_no=?').get(id, docNo) || null;
    const preview = { id, docNo: docNo || null, apply, status: b.status, before };

    if (b.status === 'pending') {
      // pending = 取消覆盖（照抄 2.1：docNo 有则 delete cur.docs[docNo]，否则 delete cur.status）
      if (!apply) return { ...preview, dryRun: true, after: null };
      db.prepare('DELETE FROM v3_reserve_override WHERE candidate_id=? AND doc_no=?').run(id, docNo);
      logOperation(db, { operationType: 'reserve_override', objectType: 'reserve_override', objectId: `${id}${docNo ? '|' + docNo : ''}`, before, after: null, operator: b.operator || 'web' });
      return { ...preview, dryRun: false, ok: true, after: null };
    }

    const after = { candidate_id: id, doc_no: docNo, status: b.status, note: b.note != null ? b.note : (before ? before.note : null) };
    if (!apply) return { ...preview, dryRun: true, after };

    const ts = now();
    db.prepare(`INSERT INTO v3_reserve_override (candidate_id, doc_no, status, note, updated_at)
        VALUES (?,?,?,?,?)
      ON CONFLICT(candidate_id, doc_no) DO UPDATE SET status=excluded.status, note=excluded.note, updated_at=excluded.updated_at`)
      .run(id, docNo, after.status, after.note, ts);
    logOperation(db, { operationType: 'reserve_override', objectType: 'reserve_override', objectId: `${id}${docNo ? '|' + docNo : ''}`, before, after, operator: b.operator || 'web' });
    return { ...preview, dryRun: false, ok: true, after: { ...after, updatedAt: ts } };
  });
}

/**
 * POST /api/reserve/batch/:id/void —— 作废批次
 * 填表（reserve_fill.js）只是把 OA 页面填好，没暂存就不算真正发起，所以作废=把本地记录标记为
 * void，让这些凭证候选重新回到待处理池；不涉及任何外部系统调用。等价移植 2.1 voidBatch，一字不改逻辑。
 */
function voidBatch({ params, body }) {
  const b = body || {};
  const batchId = Number(params && params.id) || Number(b.batchId);
  if (!Number.isInteger(batchId) || batchId <= 0) throw err('PARAM_INVALID', '批次 id 非法');
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const batch = db.prepare('SELECT * FROM reserve_batch WHERE id=?').get(batchId);
    if (!batch) throw err('NOT_FOUND', '批次不存在');
    if (batch.status === 'running') throw err('BUSY', '该批次正在填表，等它跑完再作废');
    if (batch.status === 'void') return { batchId, apply, dryRun: !apply, ok: true, status: 'void', hint: '这条已经作废过了', noop: true };

    const preview = { batchId, apply, before: { status: batch.status } };
    if (!apply) return { ...preview, dryRun: true, willVoid: true };

    const ts = now();
    const message = `已作废（原状态 ${batch.status}）：填表不等于发起，页面没暂存就等于没发，可重新勾选再填`;
    db.prepare('UPDATE reserve_batch SET status=\'void\', message=?, finished_at=? WHERE id=?').run(message, ts, batchId);
    db.prepare('UPDATE reserve_batch_item SET status=\'void\' WHERE batch_id=?').run(batchId);
    logOperation(db, { operationType: 'reserve_batch_void', objectType: 'reserve_batch', objectId: batchId, before: { status: batch.status }, after: { status: 'void' }, operator: b.operator || 'web' });
    return { ...preview, dryRun: false, ok: true, status: 'void', hint: '已作废，这张凭证回到候选可重新勾选' };
  });
}

module.exports = { override, voidBatch };
