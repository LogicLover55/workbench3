'use strict';
/**
 * workbench.resolveException —— 单条异常人工处置（无单据上下文的发票级/附件级异常）。
 * 等价移植：legacy/v2_workbench2/backend/controllers/workbench.js#resolveException。
 * body: { apply, status:'resolved'|'ignored', note, operator }
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

function resolveException({ params, body }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', 'id 非法');
  const b = body || {};
  const status = b.status === 'ignored' ? 'ignored' : 'resolved';
  const note = String(b.note || '').trim();
  const operator = b.operator || 'web';
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const ex = db.prepare('SELECT * FROM exception_item WHERE id=?').get(id);
    if (!ex) throw err('NOT_FOUND', `异常不存在：${id}`);

    const preview = {
      apply, id, type: ex.exception_type, objectType: ex.object_type,
      objectId: ex.object_id, before: { status: ex.status }, after: { status, note: note || null },
    };
    if (!apply) return preview;
    if (note.length < 2) throw err('PARAM_INVALID', '需填写说明（至少 2 个字）');

    const ts = now();
    db.prepare(`UPDATE exception_item SET status=?, resolved_at=?, resolution_note=? WHERE id=?`)
      .run(status, ts, `${operator}：${note}`, id);
    logOperation(db, {
      operationType: 'resolve_exception', objectType: ex.object_type, objectId: ex.object_id,
      before: { status: ex.status }, after: { status, note, exceptionId: id, type: ex.exception_type },
      operator,
    });
    return preview;
  });
}

module.exports = { resolveException };
