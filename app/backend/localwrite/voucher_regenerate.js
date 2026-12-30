'use strict';
/**
 * 草稿重新生成（POST /api/vouchers/drafts/:id/regenerate）
 *
 * 等价移植对象：2.1 workbench2/backend/controllers/vouchers.js#regenerateDraft
 *   （2026-11-12 用户报"工资草稿红字行丢"之后补的：一键按模板重算，丢弃手改）
 *
 * 3.0 原判定"不实现"（见 localwrite/index.js 头注释第 19 行）。2026-12-07 按用户
 * "2.1 已打通的能力 3.0 都要有"改为落地。
 *
 * 与 2.1 的差异（刻意，记入报告）：
 *   1) 多单据合并生成的草稿（oa_ids 长度 > 1）直接拒绝，不猜"这么多张里哪张对应原草稿"。
 *      2.1 的 draftSvc.generate 只返回单张，3.0 可能返回多张（同期间连出开票+税金），
 *      猜错会把这张草稿覆盖成别的单的分录——宁可报错让人工作废重来。
 *   2) 覆盖前把原分录完整写进 operation_log（operationType=draft.regenerate 的 before），
 *      2.1 的 save 只记摘要与合计，重算后想回退查不到行明细。
 *
 * 两条分支（与 2.1 一致）：
 *   a. transfer 型（工资/社保/代发等模板型）：meta.transfer 里的 itemId 或 candidateId
 *      交回 transferVoucherService.plan 重算，拿到 lines 再覆盖。
 *   b. 普通 OA 型：按草稿的 oa_ids 交回规则引擎 generate 重算。
 */
const { withWriteTx, now, logOperation, err, cfg } = require('./_core');
const dbm = require('../repo/db');

function readDb() { return dbm.open(cfg()); }
function parseJson(s, dft) { if (!s) return dft; try { return JSON.parse(s); } catch (e) { return dft; } }
let _svc = null;
/** legacy 规则引擎懒加载（1475 行，避免拖慢服务启动） */
function svc() { return _svc || (_svc = require('../app/queries/services/voucherDraftService')); }

function sumOf(lines, side) {
  return (lines || []).filter(l => l.side === side).reduce((s, l) => s + Number(l.amountCents || 0), 0);
}
function amountOf(lines) {
  return { lineCount: (lines || []).length, debitCents: sumOf(lines, 'debit'), creditCents: sumOf(lines, 'credit') };
}

function regenerateDraft({ params, body }) {
  const id = Number(params && params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '草稿 id 非法');
  const b = body || {};
  const apply = b.apply === true;
  const operator = b.operator || 'web';

  const rd = readDb();
  let d;
  try { d = rd.prepare('SELECT * FROM voucher_draft WHERE id=?').get(id); } finally { rd.close(); }
  if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
  if (!['draft', 'exported'].includes(d.status)) {
    throw err('DRAFT_LOCKED', `草稿状态 ${d.status} 不允许重新生成（只有 draft / exported 的能重算；已写入 NCC 的先作废）`);
  }

  const meta = parseJson(d.meta_json, {});
  const beforeLines = parseJson(d.lines_json, []);
  const base = {
    apply, draftId: id, draftNo: d.draft_no, sourceType: d.source_type, status: d.status,
    before: amountOf(beforeLines),
  };

  let after = null;
  let branch = null;

  // ---- 分支 a：模板型（工资/社保/代发…）----
  const tr = meta.transfer || null;
  if (tr && (tr.itemId != null || tr.candidateId)) {
    branch = 'transfer';
    const args = tr.itemId != null
      ? { itemIds: [Number(tr.itemId)] }
      : { candidateIds: [String(tr.candidateId)] };
    const pre = require('./transfer_voucher').plan({ body: args });
    const p = (pre.plans || [])[0];
    if (!p || !(p.lines || []).length) {
      const why = (p && (p.blockers || []).map(x => (x && x.message) || String(x)).join('；')) || '按转账模板算不出分录';
      throw err('DRAFT_INVALID', `重新生成失败：${why}`);
    }
    after = {
      summary: p.summary || d.summary,
      voucherDate: p.voucherDate || now().slice(0, 10),
      lines: (p.lines || []).map((l, i) => ({ ...l, no: i + 1 })),
      warnings: (p.warnings || []).map(w => (w && w.message) || String(w)),
    };
  } else {
    // ---- 分支 b：普通 OA 型 ----
    branch = 'oa';
    const oaIds = parseJson(d.oa_ids, null) || (d.oa_id ? [d.oa_id] : []);
    if (oaIds.length !== 1) {
      throw err('DRAFT_INVALID', oaIds.length === 0
        ? '该草稿没有单据来源（可能在凭证页手写），无规则可重算；需要重算请作废后重新生成'
        : `该草稿由 ${oaIds.length} 张单据合并生成，无法一键重算（会算成另一张单的分录）；请作废本草稿后在凭证页重新生成`);
    }
    // 规则引擎的"同单据已有未结束草稿"查重会把**本草稿自己**算成重复（2.1 的 regenerateDraft
    // 也有这个毛病，所以 2.1 这条分支实际从未跑通，见 chip 说明）。这里先自己排掉自身：
    // 只有当该单据还存在**别的**未结束草稿时才拦，否则带 ignoreExisting 越过引擎的查重。
    const rd2 = readDb();
    let others = [];
    try {
      others = rd2.prepare(`SELECT id, draft_no, source_type, meta_json FROM voucher_draft
        WHERE id<>? AND status<>'cancelled' AND (oa_id=? OR oa_ids LIKE ?)`)
        .all(id, Number(oaIds[0]), `%${oaIds[0]}%`);
    } finally { rd2.close(); }
    // 开票一单两张（开票 group=invoice / 应承担税金 group=tax）：另一张同组草稿不算冲突（2026-12-15）
    const slotOf = (m, st) => {
      if (!m || m.mode !== 'invoice') return null;
      if (m.group === 'invoice' || m.group === 'tax') return m.group;
      return st === 'invoice_tax' ? 'tax' : (st === 'invoice_oa' ? 'invoice' : 'invoice');
    };
    const curSlot = slotOf(meta, d.source_type);
    if (curSlot) others = others.filter(x => { const sl = slotOf(parseJson(x.meta_json, {}), x.source_type); return !sl || sl === curSlot; });
    if (others.length) {
      throw err('DRAFT_INVALID',
        `该单据还有未结束的草稿 ${others.map(x => x.draft_no).join('、')}，先在凭证页作废它再重算本草稿`);
    }
    const g = svc().generate({ oaIds: oaIds.map(Number), operator, ignoreExisting: true });
    if (!g.ok) {
      const why = (g.blockers || []).map(x => (x && x.message) || String(x)).join('；') || '生成被规则阻断';
      throw err('DRAFT_INVALID', `重新生成失败：${why}`, { blockers: g.blockers || [] });
    }
    const list = (g.drafts && g.drafts.length) ? g.drafts : [g.draft];
    let nd;
    if (list.length === 1) {
      nd = list[0];
    } else if (curSlot) {
      // 开票两张：按本草稿的槽位挑对应那张（group=invoice / tax）
      nd = list.find(x => slotOf(x.meta || {}, x.sourceType) === curSlot);
      if (!nd) {
        throw err('DRAFT_INVALID',
          `按这张单算出了 ${list.length} 张草稿（${list.map(x => x.meta && x.meta.group || x.sourceType).join('/')}），与本草稿分组 ${curSlot} 对不上；请作废后在凭证页重新生成`);
      }
    } else {
      throw err('DRAFT_INVALID',
        `按这张单算出了 ${list.length} 张草稿，无法判断该覆盖哪一张；请作废本草稿后在凭证页重新生成`);
    }
    // 2026-12-25：附单据数随重算一起更新（开票单逐张发票后 票数+1 会变，如 838 两张票 2→3）
    after = { summary: nd.summary, voucherDate: nd.voucherDate, attachment: nd.attachment, lines: nd.lines || [], warnings: g.warnings || [] };
  }

  if (!after.lines.length) throw err('DRAFT_INVALID', '重新生成算出的分录为空，未覆盖原草稿');
  if (sumOf(after.lines, 'debit') !== sumOf(after.lines, 'credit')) {
    throw err('DRAFT_INVALID',
      `重新生成借贷不平（借 ${sumOf(after.lines, 'debit')} / 贷 ${sumOf(after.lines, 'credit')}），未覆盖原草稿`);
  }

  const out = {
    ...base, branch,
    after: amountOf(after.lines), summary: after.summary, voucherDate: after.voucherDate,
    warnings: after.warnings || [],
    lines: after.lines,
    scopeNote: apply ? null : '预演：只算新分录，没有覆盖草稿行；apply:true 才重写。',
  };
  if (!apply) return out;

  // 覆盖走 vouchers.saveDraft（同一套科目/辅助校验与写库口径，不重复实现）
  const saved = require('./vouchers').saveDraft({
    params: { id },
    body: { apply: true, lines: after.lines, summary: after.summary, voucherDate: after.voucherDate, attachment: after.attachment, operator },
  });

  withWriteTx((db) => {
    logOperation(db, {
      operationType: 'draft.regenerate', objectType: 'voucher_draft', objectId: String(id),
      before: { lines: beforeLines, summary: d.summary, totalDebitCents: d.total_debit_cents, totalCreditCents: d.total_credit_cents },
      after: { branch, lines: after.lines.length, debit: out.after.debitCents, credit: out.after.creditCents, validationOk: saved.ok },
      operator,
    });
  });

  return { ...out, apply: true, ok: saved.ok !== false, validation: saved.validation || null };
}

module.exports = { regenerateDraft };
