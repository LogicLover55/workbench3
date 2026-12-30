'use strict';
/**
 * 凭证草稿人工切换（POST /api/vouchers/drafts/:id/switch）——2026-12-27 用户裁决
 *
 * 口径：config/rules/voucher-switch.json（纯规则 backend/domain/rules/voucherSwitch.js）。
 * 本模块只做「读草稿 → 调规则 → 复用 saveDraft 落库」：
 *   - 默认 dry-run（body.apply===true 才落库，与其他本地写接口一致）；
 *   - 落库走 vouchers.saveDraft，同一套 savedLines / fillProjectAux / cashflow.apply / validateLinesLocal，
 *     切换后现金流按货币资金净额自动重挂（转账增减资金方向翻转后必须重挂），审计落 draft.save；
 *   - 切换类型 kind：transfer.increase / transfer.decrease / material.settle / material.borrow /
 *     loan.over / loan.under / loan.ownerPay / loan.normal。
 */
const dbm = require('../repo/db');
const { cfg, err } = require('./_core');
const vouchers = require('./vouchers');
const N = require('../domain/rules');

function parseJson(s, dft) { if (!s) return dft; try { return JSON.parse(s); } catch (e) { return dft; } }

/** 取草稿关联发票的销方（材料切换结算单样式时补客商辅助；本地无票/多销方则留空，由调用方传） */
function sellerOfInvoices(db, lines) {
  const ids = [...new Set((lines || []).flatMap(l => l.invoiceIds || []))].map(Number).filter(x => x > 0);
  if (!ids.length) return '';
  try {
    const ph = ids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT DISTINCT seller_name FROM invoice WHERE id IN (${ph})`).all(...ids);
    const names = [...new Set(rows.map(r => String(r.seller_name || '').trim()).filter(Boolean))];
    return names.length === 1 ? names[0] : '';
  } catch (e) { return ''; }
}

function switchDraft({ params, body }) {
  const id = Number(params && params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '草稿 id 非法');
  const b = body || {};
  const kind = String(b.kind || b.switch || '').trim();
  if (!kind) throw err('PARAM_INVALID', '需提供切换类型 kind');
  const apply = b.apply === true;
  const R = cfg().rules;

  const db = dbm.open(cfg());
  let d; let lines; let meta; let tplSnap; let defaultProject; let counterparty;
  try {
    d = db.prepare('SELECT * FROM voucher_draft WHERE id=?').get(id);
    if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
    if (!['draft', 'exported'].includes(d.status)) throw err('DRAFT_LOCKED', `草稿状态 ${d.status} 不允许切换`);
    lines = parseJson(d.lines_json, []);
    meta = parseJson(d.meta_json, {});
    tplSnap = parseJson(d.template_json, null);
    defaultProject = vouchers._internal.defaultProjectOf(d.book);
    counterparty = String(b.counterparty || '').trim() || sellerOfInvoices(db, lines);
  } finally { try { db.close(); } catch (e) { /* ignore */ } }

  const ctx = {
    lines, meta, templateSnapshot: tplSnap, book: d.book, summary: d.summary || '', defaultProject,
  };
  const opts = {
    applicant: b.applicant, counterparty, suffix: b.suffix, project: b.project || defaultProject,
  };
  const r = N.voucherSwitch.apply(ctx, kind, opts, R);
  const preview = {
    apply, draftId: id, draftNo: d.draft_no, kind,
    before: { lineCount: lines.length, summary: d.summary, debitCents: d.total_debit_cents, creditCents: d.total_credit_cents },
    messages: r.messages || [],
    blockers: r.blockers || [],
    ok: r.ok,
    after: r.ok ? { lineCount: r.lines.length, summary: r.summary != null ? r.summary : d.summary, lines: r.lines } : null,
  };
  if (!r.ok || !apply) return preview;

  const saved = vouchers.saveDraft({
    params: { id },
    body: {
      lines: r.lines,
      summary: r.summary != null ? r.summary : d.summary,
      voucherDate: d.voucher_date,
      attachment: d.attachment,
      operator: b.operator || 'web',
      apply: true,
    },
  });
  return {
    ...preview,
    saved: {
      ok: saved.ok, validation: saved.validation, warnings: saved.warnings,
      after: saved.after, auxAutoFilled: saved.auxAutoFilled,
    },
    validation: saved.validation,
    warnings: saved.warnings,
    ok: saved.ok,
  };
}

module.exports = { switchDraft, _internal: { sellerOfInvoices } };
