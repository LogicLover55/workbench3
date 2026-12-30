'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 凭证草稿 / 绑定仓储（P5 骨架）
//
// 职责边界：
//   - 本层只做 SQL，不做任何业务判断（9 项检查在 rules/voucher.js，编排在 services/voucherService.js）
//   - 草稿状态机：draft → exported → entered → posted；异常态 exception；作废 cancelled
//   - 绑定只认 pk_voucher（手册 §4：号会重排，号不是身份）
const { get, all, run } = require('../support/db');
const { now } = require('../support/date');
const cfgMod = require('../support/config');

/** 草稿号：DR-<账簿缩写>-<YYYYMM>-<3 位序号>；简称取 books.json 的 abbr（v2.1.40，此前写死松岭/竹溪） */
function nextDraftNo(book, period) {
  const prefix = `DR-${cfgMod.bookAbbr(book)}-${String(period || '').replace('-', '')}`;
  const row = get(`SELECT draft_no FROM voucher_draft WHERE draft_no LIKE ? ORDER BY draft_no DESC LIMIT 1`,
    [`${prefix}-%`]);
  const seq = row ? Number(String(row.draft_no).split('-').pop()) + 1 : 1;
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}

function insert(d) {
  const ts = now();
  const res = run(`INSERT INTO voucher_draft
    (draft_no,book,fiscal_year,period,voucher_date,source_type,oa_id,status,template_version,template_json,
     total_debit_cents,total_credit_cents,lines_json,validation_json,confirmed_by,confirmed_at,
     ncc_pk_voucher,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [d.draftNo, d.book, d.fiscalYear, d.period, d.voucherDate || null, d.sourceType, d.oaId || null,
      d.status || 'draft', d.templateVersion || null,
      // 渲染快照：模板文件改了也要能复现这张草稿当时用的是哪套科目/口径
      d.templateSnapshot ? JSON.stringify(d.templateSnapshot) : null,
      d.totalDebitCents || 0, d.totalCreditCents || 0, JSON.stringify(d.lines || []),
      d.validation ? JSON.stringify(d.validation) : null,
      d.confirmedBy || null, d.confirmedAt || null, d.nccPkVoucher || null, ts, ts]);
  return Number(res.lastInsertRowid);
}

function getById(id) { return get('SELECT * FROM voucher_draft WHERE id=?', [id]); }
function getByNo(no) { return get('SELECT * FROM voucher_draft WHERE draft_no=?', [no]); }

/**
 * 完整插入（0006 起：合并单号 / 头摘要 / 附单据数 / 元信息）。
 * 保留原 insert() 不动，避免 tools/draft.js 等既有调用点受影响。
 */
function insertFull(d) {
  const ts = now();
  const res = run(`INSERT INTO voucher_draft
    (draft_no,book,fiscal_year,period,voucher_date,source_type,oa_id,oa_ids,status,template_version,template_json,
     summary,attachment,meta_json,
     total_debit_cents,total_credit_cents,lines_json,validation_json,confirmed_by,confirmed_at,
     ncc_pk_voucher,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [d.draftNo, d.book, d.fiscalYear, d.period, d.voucherDate || null, d.sourceType, d.oaId || null,
      d.oaIds ? JSON.stringify(d.oaIds) : null, d.status || 'draft', d.templateVersion || null,
      d.templateSnapshot ? JSON.stringify(d.templateSnapshot) : null,
      d.summary || null, d.attachment == null ? null : Number(d.attachment),
      d.meta ? JSON.stringify(d.meta) : null,
      d.totalDebitCents || 0, d.totalCreditCents || 0, JSON.stringify(d.lines || []),
      d.validation ? JSON.stringify(d.validation) : null,
      d.confirmedBy || null, d.confirmedAt || null, d.nccPkVoucher || null, ts, ts]);
  return Number(res.lastInsertRowid);
}

/** 内容更新（手改后保存）：不动 draft_no / status / 创建时间 */
function updateContent(id, d) {
  const ts = now();
  return run(`UPDATE voucher_draft SET voucher_date=?,period=?,fiscal_year=?,summary=?,attachment=?,
      total_debit_cents=?,total_credit_cents=?,lines_json=?,validation_json=?,meta_json=?,updated_at=?
    WHERE id=?`,
    [d.voucherDate || null, d.period || null, d.fiscalYear || null, d.summary || null,
      d.attachment == null ? null : Number(d.attachment),
      d.totalDebitCents || 0, d.totalCreditCents || 0, JSON.stringify(d.lines || []),
      d.validation ? JSON.stringify(d.validation) : null,
      d.meta ? JSON.stringify(d.meta) : null, ts, id]);
}

/** 写入结果回填 */
function markWritten(id, p) {
  // 0018：重新写入成功 = 又有了凭证，必须清掉「原 X 号已被 NCC 删除」的标记，
  // 否则草稿头上会挂着红徽标说新写的号也被删了。
  return run(`UPDATE voucher_draft SET status='entered', ncc_pk_voucher=?, ncc_num=?, written_at=?,
      written_by=?, write_json=?, validation_json=?, ncc_vanished_at=NULL, ncc_vanish_note=NULL, updated_at=? WHERE id=?`,
    [p.pkVoucher, p.num == null ? null : Number(p.num), now(), p.by || null,
      p.writeJson ? JSON.stringify(p.writeJson) : null,
      p.validation ? JSON.stringify(p.validation) : null, now(), id]);
}

/** 同一单据未结束的草稿（draft/exported/entered）——用于检查第 7 项「无重复草稿」 */
function openByOa(oaId) {
  return all(`SELECT * FROM voucher_draft
    WHERE oa_id=? AND status IN ('draft','exported','entered') ORDER BY id DESC`, [oaId]);
}

function list({ status = null, book = null, period = null, limit = 200 } = {}) {
  const where = [], p = [];
  if (status) { where.push('status=?'); p.push(status); }
  if (book) { where.push('book=?'); p.push(book); }
  if (period) { where.push('period=?'); p.push(period); }
  p.push(limit);
  return all(`SELECT * FROM voucher_draft ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY id DESC LIMIT ?`, p);
}

function setStatus(id, status, patch = {}) {
  const sets = ['status=?', 'updated_at=?'];
  const p = [status, now()];
  for (const k of ['ncc_pk_voucher', 'confirmed_by', 'confirmed_at', 'validation_json']) {
    if (patch[k] !== undefined) { sets.push(`${k}=?`); p.push(patch[k]); }
  }
  p.push(id);
  return run(`UPDATE voucher_draft SET ${sets.join(',')} WHERE id=?`, p);
}

/** 累计被草稿占用的发票 id（跨草稿，排除指定草稿自身） */
function occupiedInvoiceIds(excludeDraftId = null) {
  const rows = all(`SELECT id, lines_json FROM voucher_draft
    WHERE status IN ('draft','exported','entered','posted')${excludeDraftId ? ' AND id<>?' : ''}`,
    excludeDraftId ? [excludeDraftId] : []);
  const set = new Set();
  for (const r of rows) {
    let lines = [];
    try { lines = JSON.parse(r.lines_json || '[]'); } catch (e) { lines = []; }
    for (const l of lines) {
      for (const iid of (l.invoiceIds || [])) set.add(Number(iid));
    }
  }
  return set;
}

// ---------------- 绑定 ----------------

function insertBind(b) {
  const res = run(`INSERT INTO voucher_bind
    (voucher_id,draft_id,pk_voucher,book,period,voucher_no,bound_by,bound_at,verify_json)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    [b.voucherId || null, b.draftId || null, b.pkVoucher, b.book || null, b.period || null,
      b.voucherNo == null ? null : b.voucherNo, b.boundBy || null, now(),
      b.verify ? JSON.stringify(b.verify) : null]);
  return Number(res.lastInsertRowid);
}

function bindsByDraft(draftId) {
  return all('SELECT * FROM voucher_bind WHERE draft_id=? ORDER BY id', [draftId]);
}

function bindsByPk(pk) {
  return all('SELECT * FROM voucher_bind WHERE pk_voucher=? ORDER BY id', [pk]);
}

function draftBoundToPk(pk, excludeDraftId = null) {
  return all(`SELECT * FROM voucher_bind WHERE pk_voucher=?${excludeDraftId ? ' AND draft_id<>?' : ''}`,
    excludeDraftId ? [pk, excludeDraftId] : [pk]);
}

function deleteBind(id) { return run('DELETE FROM voucher_bind WHERE id=?', [id]); }

module.exports = {
  nextDraftNo, insert, insertFull, updateContent, markWritten,
  getById, getByNo, openByOa, list, setStatus, occupiedInvoiceIds,
  insertBind, bindsByDraft, bindsByPk, draftBoundToPk, deleteBind,
};
