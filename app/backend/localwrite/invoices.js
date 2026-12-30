'use strict';
/**
 * invoices.handover —— 记录/撤销发票交接税务会计（人工层）。
 * 等价移植：legacy/v2_workbench2/backend/controllers/invoices.js#handover。
 * 只写 invoice_handover，不动 invoice 与易税数据——认证状态永远由易税推导（2.1 原注释）。
 *
 * certifiedStatusCodes：2.1 用 labels.yishuiStatuses('certified')，经核实 3.0
 * config/rules/yishui-status.json 的真实结构是顶层 certified:["20","25"] 数组（不是给每个
 * code 打 category 字段），按实际结构读，不按猜测的字段名凑。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

function certifiedStatusCodes(cfg) {
  const ys = cfg.rules.yishuiStatus || {};
  return Array.isArray(ys.certified) ? ys.certified : [];
}

function handover({ body }) {
  const b = body || {};
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length) throw err('PARAM_INVALID', '需提供 ids（发票 id 数组）');
  const action = b.action === 'undo' ? 'undo' : 'mark';
  const apply = b.apply === true;
  const operator = b.operator || 'web';

  return withWriteTx((db) => {
    const ph = ids.map(() => '?').join(',');
    const invs = db.prepare(`SELECT i.id, i.invoice_no, i.tax_cents FROM invoice i WHERE i.id IN (${ph})`).all(...ids);
    if (!invs.length) throw err('NOT_FOUND', '这些发票 id 都不存在');

    const preview = {
      apply, action, requested: ids.length, found: invs.length, note: b.note || null,
      batchNo: null, items: invs.map(i => ({ id: i.id, invoiceNo: i.invoice_no })),
    };

    if (action === 'undo') {
      const cur = db.prepare(`SELECT h.id, h.invoice_id, h.batch_no FROM invoice_handover h WHERE h.invoice_id IN (${ph})`).all(...ids);
      preview.rows = cur.length;
      if (!apply) return preview;
      for (const r of cur) db.prepare('DELETE FROM invoice_handover WHERE id=?').run(r.id);
      logOperation(db, {
        operationType: 'invoice_handover_undo', objectType: 'invoice', objectId: ids.join(','),
        before: { batches: cur.map(c => c.batch_no) }, after: null, operator,
      });
      preview.removed = cur.length;
      return preview;
    }

    const cfg = require('./_core').cfg();
    const certifiedCodes = certifiedStatusCodes(cfg);
    let certified = [];
    if (certifiedCodes.length) {
      const cph = certifiedCodes.map(() => '?').join(',');
      certified = db.prepare(`SELECT i.id FROM invoice i
        WHERE i.id IN (${ph}) AND IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l
          WHERE l.inv_no=i.invoice_no),'05') IN (${cph})`).all(...ids, ...certifiedCodes).map(r => r.id);
    }
    const todo = invs.filter(i => !certified.includes(i.id));
    preview.certifiedSkipped = certified.length;

    const ts = now();
    const day = ts.slice(0, 10).replace(/-/g, '');
    const seqRow = db.prepare(`SELECT COUNT(DISTINCT batch_no) c FROM invoice_handover WHERE batch_no LIKE ?`).get(`H${day}-%`);
    const batchNo = `H${day}-${(seqRow ? seqRow.c : 0) + 1}`;
    preview.batchNo = batchNo;

    if (!apply) return preview;
    for (const i of todo) {
      db.prepare(`INSERT INTO invoice_handover (invoice_id,batch_no,handed_at,handed_by,note,created_at)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(invoice_id,batch_no) DO NOTHING`)
        .run(i.id, batchNo, ts, operator, b.note || null, ts);
    }
    logOperation(db, {
      operationType: 'invoice_handover', objectType: 'invoice', objectId: todo.map(i => i.id).join(','),
      before: null, after: { batchNo, count: todo.length, note: b.note || null }, operator,
    });
    preview.recorded = todo.length;
    return preview;
  });
}

module.exports = { handover };
