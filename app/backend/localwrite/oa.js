'use strict';
/**
 * oa.setAmount / oa.needInvoice / oa.markNotApplicable —— 单据字段人工写入。
 * 等价移植：legacy/v2_workbench2/backend/controllers/oa.js 的同名函数（setAmount/setNeedInvoice/markNotApplicable）。
 *
 * 与 2.1 的刻意差异（已在调研报告里记录，供用户核实）：
 *   2.1 写完字段后立即调 statusService.recalc({docIds:[id],apply:true}) 把 processing_status/
 *   next_action 重新计算并落库（连带写 oa_status_history）。那套"重算引擎"与有争议的 sync.recalc
 *   是同一份代码（services/statusService.js#recalc/buildContexts）。本模块不重建这台引擎、不在这里
 *   persist 重算后的状态字段——只把本次请求要改的字段改对、审计写对；返回体里附一份只读的
 *   Q.recalcPreview（3.0 已有、已验证安全的只读预演），告诉调用方"如果现在跑一次重算，状态会变成
 *   什么"，但不落库。等 sync.recalc 的口径定了，再决定要不要把"写完字段 → 落库重算"接回来。
 *
 * oa.setAmount 的 amount_source='manual' 口径核实（技术细节，已自行判断，记录依据）：
 *   config/rules/oa-amount.json + backend/app/config.js 的启动校验禁止 sourceOrder/allowedSources
 *   里出现 manual（"都取不到阻断，不人工兜底"，2026-11-26 11:45 裁决）——但那条禁止的是**自动取数
 *   管线**的静默兜底，不是禁止人工显式修正这个独立功能。证据：config/rules/enums.json 仍登记
 *   oa_document.amount_source 的合法值包含 "manual":"人工补录"，且 2.1 本来就把它做成一个需要
 *   force=true 才能覆盖既有金额、且写 operation_log 留痕的显式人工动作，与"自动管线兜底"是两件事。
 *   因此按 2.1 原语义实现，不在本次范围内停下来找用户裁决；如判断有误，请在复核报告时指出。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

function loadDoc(db, oaId) {
  const id = Number(oaId);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', 'oaId 非法');
  const d = db.prepare('SELECT * FROM oa_document WHERE id=?').get(id);
  if (!d) throw err('NOT_FOUND', `单据不存在：${id}`);
  return d;
}

/** 只读重算预演（不落库），复用 3.0 已有的 statusModel.recalcPreview；失败不阻断主写入 */
// 2026-12-02 修正：Q.recalcPreview（app/queries/index.js）是 HTTP 请求体适配层，读的参数名是
// b.oaIds（与 dispatch.js 里真实 HTTP 请求体字段一致），不是 docIds——后者是内部 statusModel.recalcPreview
// 自己的参数名。这里之前传 docIds 导致 b.oaIds 恒为 undefined，预演退化成全量（不影响真正落库的字段，
// 只影响这条返回给调用方的"预演会怎么变"信息准确性）。此 bug 由组2本地写审计时发现，核实后直接修正。
function recalcPreviewSafe(oaId) {
  try {
    const Q = require('../app/queries');
    return Q.recalcPreview({ oaIds: [Number(oaId)] });
  } catch (e) {
    return { error: e.message };
  }
}

/** 补录金额（仅 amount_missing；已有金额须 force） */
function setAmount({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const doc = loadDoc(db, params.oaId);

    let cents = null;
    if (b.amountCents != null) cents = Math.round(Number(b.amountCents));
    else if (b.amountYuan != null) cents = Math.round(Number(b.amountYuan) * 100);
    else throw err('PARAM_INVALID', '需提供 amountYuan 或 amountCents');

    if (!Number.isFinite(cents) || cents <= 0) throw err('PARAM_INVALID', '金额必须为正数');
    if (cents > 1e11) throw err('PARAM_INVALID', '金额过大（上限 10 亿元）');

    if (doc.amount_cents != null && b.force !== true) {
      throw err('BLOCKED_BY_CHECK',
        `该单据已有金额 ${(Number(doc.amount_cents) / 100).toFixed(2)}，覆盖需 force=true`);
    }

    const preview = {
      apply, oaId: doc.id, docNo: doc.doc_no,
      before: { amountCents: doc.amount_cents, amountSource: doc.amount_source },
      after: { amountCents: cents, amountSource: 'manual' },
    };
    if (!apply) return preview;

    const ts = now();
    db.prepare('UPDATE oa_document SET amount_cents=?, amount_source=?, updated_at=? WHERE id=?')
      .run(cents, 'manual', ts, doc.id);
    logOperation(db, {
      operationType: 'set_amount', objectType: 'oa', objectId: doc.id,
      before: { amountCents: doc.amount_cents }, after: { amountCents: cents },
      operator: b.operator || 'web',
    });
    preview.recalcPreview = recalcPreviewSafe(doc.id);
    return preview;
  });
}

/** 标记不适用（无需票 / 不纳入闭环） */
function markNotApplicable({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const doc = loadDoc(db, params.oaId);

    const preview = {
      apply, oaId: doc.id, docNo: doc.doc_no,
      before: { needsInvoiceFinal: doc.needs_invoice_final, status: doc.processing_status },
      after: { needsInvoiceFinal: 0, missingAction: 'not_applicable', status: 'not_applicable' },
      reason: b.reason || null,
    };
    if (!apply) return preview;

    const ts = now();
    db.prepare('UPDATE oa_document SET needs_invoice_final=0, missing_action=?, updated_at=? WHERE id=?')
      .run('not_applicable', ts, doc.id);
    db.prepare(`INSERT INTO manual_decision
        (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
      VALUES ('oa',?,'not_applicable','1',?,?,?, 'manual', ?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        decision_value='1', note=excluded.note, operator=excluded.operator, decided_at=excluded.decided_at`)
      .run(String(doc.id), b.reason || null, b.operator || 'web', ts, `oa|not_applicable|${doc.id}`);
    logOperation(db, {
      operationType: 'mark_not_applicable', objectType: 'oa', objectId: doc.id,
      before: { status: doc.processing_status }, after: { needsInvoiceFinal: 0 },
      operator: b.operator || 'web',
    });
    preview.recalcPreview = recalcPreviewSafe(doc.id);
    return preview;
  });
}

/** 人工判定是否需要发票：need = true | false | 'auto' */
function setNeedInvoice({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;
  const need = b.need;

  return withWriteTx((db) => {
    const doc = loadDoc(db, params.oaId);

    if (!(need === true || need === false || need === 'auto' || need === 'true' || need === 'false')) {
      throw err('PARAM_INVALID', "need 取值：true / false / 'auto'");
    }
    const final = (need === 'auto') ? null : (need === true || need === 'true' ? 1 : 0);

    const preview = {
      apply, oaId: doc.id, docNo: doc.doc_no,
      before: { needsInvoiceFinal: doc.needs_invoice_final, auto: doc.needs_invoice_auto },
      after: { needsInvoiceFinal: final },
    };
    if (!apply) return preview;

    const ts = now();
    db.prepare('UPDATE oa_document SET needs_invoice_final=?, updated_at=? WHERE id=?').run(final, ts, doc.id);
    db.prepare(`INSERT INTO manual_decision
        (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
      VALUES ('oa',?,'needs_invoice',?,?,?,?, 'manual', ?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        decision_value=excluded.decision_value, note=excluded.note,
        operator=excluded.operator, decided_at=excluded.decided_at`)
      .run(String(doc.id), final == null ? 'auto' : String(final), b.note || null,
        b.operator || 'web', ts, `oa|needs_invoice|${doc.id}`);
    logOperation(db, {
      operationType: 'set_need_invoice', objectType: 'oa', objectId: doc.id,
      before: { needsInvoiceFinal: doc.needs_invoice_final }, after: { needsInvoiceFinal: final },
      operator: b.operator || 'web',
    });
    preview.recalcPreview = recalcPreviewSafe(doc.id);
    return preview;
  });
}

module.exports = { setAmount, markNotApplicable, setNeedInvoice };
