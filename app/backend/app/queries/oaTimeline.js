'use strict';
/**
 * 3.0 原生：单据链路时间线（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/oaQuery.js#timeline。直接读 v3_ 视图 + domain/rules/labels。
 */
const { rt } = require('./_runtime');
const labelsMod = require('../../domain/rules/labels');

const REL_SRC = {
  auto_attach: '按附件票号自动关联', auto_docno: '按报账单号自动关联',
  manual_upload: '人工上传关联', amount: '按金额勾稽关联', inherit_v1: '继承旧系统关联',
};
const OCR = { done: '识别完成', failed: '识别失败', pending: '待识别', skipped: '已跳过' };
const COLLECT = { collected: '已采集', not_collected: '未采集', not_uploaded: '未上传' };
const WRITEBACK = { ok: '回写成功', failed: '回写失败', pending: '待回写' };

function timeline(oaId) {
  const { repo, R } = rt();
  const d = repo.get('SELECT * FROM v3_oa_document WHERE id=?', [Number(oaId)]);
  if (!d) return null;
  const ev = [];
  const push = (at, stage, label, detail) => { if (at) ev.push({ at, stage, label, detail: detail || null }); };

  // 1 抓取
  push(d.first_seen_at, 'fetch', 'OA 抓取入库', `来源更新 ${d.source_updated_at || '-'}`);

  // 2 附件扫描
  if (d.attach_checked_at) {
    push(d.attach_checked_at, 'attach', '附件扫描', `发现附件 ${d.attach_count == null ? '-' : d.attach_count} 个`);
  }
  const atts = repo.all('SELECT file_name, is_invoice, ocr_status, created_at FROM v3_oa_attachment WHERE oa_id=?', [d.id]);
  for (const a of atts) {
    push(a.created_at, 'attach', '附件入库', `${a.file_name || '附件'}${a.is_invoice ? '（发票类）' : ''}，识别状态：${OCR[a.ocr_status] || a.ocr_status || '未识别'}`);
  }

  // 3 发票与关系
  const invs = repo.all(`SELECT i.id, i.invoice_no, i.total_cents, i.collection_status, i.deduction_status,
      r.relation_source, r.confidence, r.created_at AS rel_at,
      dc.checked, dc.checked_at
    FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id
    LEFT JOIN v3_deduction_check dc ON dc.invoice_id=i.id
    WHERE r.oa_id=? ORDER BY r.id`, [d.id]);
  for (const i of invs) {
    push(i.rel_at, 'invoice', `发票关联 ${i.invoice_no}`,
      `${REL_SRC[i.relation_source] || i.relation_source || '关联'}，置信度 ${i.confidence == null ? '-' : i.confidence}，金额 ${(Number(i.total_cents || 0) / 100).toFixed(2)} 元`);
    if (['collected', 'deduction_confirmed', 'linked_to_voucher', 'writeback_pending', 'written_back', 'closed'].includes(i.collection_status)) {
      push(i.rel_at, 'yishui', `易税已采集 ${i.invoice_no}`, COLLECT[i.collection_status] || i.collection_status || '');
    }
    if (i.checked) push(i.checked_at, 'deduction', `抵扣额已确认`, i.invoice_no);
  }

  // 4 草稿 / 绑定
  const drafts = repo.all(`SELECT id, draft_no, status, created_at, confirmed_at, ncc_pk_voucher, ncc_num, ncc_vanished_at
      FROM v3_voucher_draft WHERE oa_id=?
    UNION
    SELECT v.id, v.draft_no, v.status, v.created_at, v.confirmed_at, v.ncc_pk_voucher, v.ncc_num, v.ncc_vanished_at
      FROM v3_voucher_draft v, json_each(v.oa_ids) je WHERE je.value=?
    ORDER BY id`, [d.id, d.id]);
  for (const dr of drafts) {
    push(dr.created_at, 'draft', `凭证草稿 ${dr.draft_no}`, labelsMod.draftStatus(dr.status, R));
    if (!dr.ncc_pk_voucher) continue;
    const v = repo.get('SELECT period, voucher_no, vanished_at FROM v3_ncc_voucher_active WHERE pk_voucher=?', [dr.ncc_pk_voucher]);
    if (dr.ncc_vanished_at || (v && v.vanished_at)) {
      push(dr.ncc_vanished_at || v.vanished_at, 'bind', '原 NCC 凭证已删除',
        `原写入 ${v ? v.period : '?'} 期第 ${v ? v.voucher_no : '?'} 号，草稿已退回可重新写入`);
      continue;
    }
    const b = repo.get('SELECT bound_at, voucher_no, period FROM v3_voucher_bind_active WHERE draft_id=? ORDER BY id DESC LIMIT 1', [dr.id]);
    push(b ? b.bound_at : dr.confirmed_at, 'bind', '绑定 NCC 凭证',
      b ? `已绑定：${b.period} 期第 ${b.voucher_no} 号凭证` : '已写入 NCC');
  }

  // 5 回写
  const wbs = repo.all(`SELECT w.created_at, w.status, w.object_id FROM v3_writeback_log w
    WHERE w.object_type='oa' AND w.object_id=? ORDER BY w.id`, [String(d.id)]);
  for (const w of wbs) push(w.created_at, 'writeback', '易税回写', WRITEBACK[w.status] || w.status);

  // 6 状态变更
  const hist = repo.all('SELECT from_status, to_status, at FROM v3_oa_status_history WHERE oa_id=? ORDER BY id', [d.id]);
  for (const h of hist) {
    ev.push({ at: h.at, stage: 'status',
      label: `状态：${h.from_status ? labelsMod.status(h.from_status, R) : '（初次入库）'} → ${labelsMod.status(h.to_status, R)}`,
      detail: null });
  }

  ev.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    oaId: d.id, docNo: d.doc_no, title: d.title,
    currentStatus: d.processing_status, nextAction: d.next_action,
    events: ev,
    stages: ['fetch', 'attach', 'invoice', 'yishui', 'deduction', 'draft', 'bind', 'writeback', 'status'],
  };
}

module.exports = { timeline };
