'use strict';
/**
 * 3.0 原生：单据全景详情（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/workbenchQuery.js#docDetail。直接读 v3_ 视图。
 * 返回 2.1 docDetail 的行数据（经视图）；3.0 现算状态覆盖在 queries/workbench.js#docDetail 里做。
 */
const { rt } = require('./_runtime');

function docDetail(oaId) {
  const { repo } = rt();
  const d = repo.get('SELECT * FROM v3_oa_document WHERE id=?', [Number(oaId)]);
  if (!d) return null;
  const cfg = rt().cfg;
  const invoices = repo.all(`SELECT i.*, r.relation_source, r.confidence, r.confirmed
    FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id WHERE r.oa_id=?`, [d.id]);
  const vouchers = repo.all(`SELECT v.*, r.relation_source, r.confidence, r.confirmed
    FROM v3_oa_voucher_relation_active r JOIN v3_ncc_voucher_active v ON v.id=r.voucher_id
    WHERE r.oa_id=? AND v.vanished_at IS NULL`, [d.id]);
  const attachments = repo.all(`SELECT id,file_name,is_invoice,ocr_status,file_path
    FROM v3_oa_attachment WHERE oa_id=?`, [d.id]);
  const history = repo.all(`SELECT from_status,to_status,reason_json,at FROM v3_oa_status_history
    WHERE oa_id=? ORDER BY id DESC LIMIT 20`, [d.id]);
  // 异常：单据级 + 挂在本单的发票级/附件级
  const exc = repo.all(`SELECT exception_type,reason,recommended_action,status,object_type
    FROM v3_exception_item
    WHERE status IN ('open','handling')
      AND ((object_type='oa' AND object_id=?)
       OR (object_type='invoice' AND object_id IN (
             SELECT i.invoice_no FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id
             WHERE r.oa_id=?))
       OR (object_type='attachment' AND object_id IN (
             SELECT CAST(a.id AS TEXT) FROM v3_oa_attachment a WHERE a.oa_id=?)))
    ORDER BY CASE object_type WHEN 'oa' THEN 0 WHEN 'invoice' THEN 1 ELSE 2 END, id DESC`,
    [String(d.id), d.id, d.id]);
  // 人工核实金额
  const amountVerified = repo.get(`SELECT note, operator, decided_at FROM v3_manual_decision
    WHERE object_type='oa' AND decision_type='amount_verified' AND dedupe_key=?`,
    [`oa|amount_verified|${d.id}`]) || null;
  // 票额差额定性
  const invoiceWaivers = repo.all(`SELECT decision_type,note,operator,decided_at FROM v3_manual_decision
    WHERE object_type='oa'
      AND decision_type IN ('invoice_short_waived','invoice_short_deferred','invoice_over_carry')
      AND object_id=? ORDER BY id DESC`, [String(d.id)]);
  const sm = (cfg.rules.status.states || {})[d.processing_status] || {};
  // 草稿入口：合并草稿的从单 oa_id 只存主单，用 json_each 展开 oa_ids 找回（UNION 自动去重）
  const drafts = repo.all(`SELECT id, draft_no, status, created_at, ncc_pk_voucher, ncc_num, ncc_vanished_at, ncc_vanish_note
      FROM v3_voucher_draft WHERE oa_id=?
    UNION
    SELECT v.id, v.draft_no, v.status, v.created_at, v.ncc_pk_voucher, v.ncc_num, v.ncc_vanished_at, v.ncc_vanish_note
      FROM v3_voucher_draft v, json_each(v.oa_ids) je WHERE je.value=?
    ORDER BY id DESC`, [d.id, d.id]);
  return {
    oa: d, invoices, vouchers, attachments, history, exceptions: exc, drafts,
    amountVerified,
    invoiceWaivers,
    statusLabel: sm.label || d.processing_status,
    severity: sm.severity || 'muted',
    nextAction: sm.next,
  };
}

module.exports = { docDetail };
