'use strict';
/**
 * 闭环判定（3.0，纯函数）——对应 2.1 rules/closure.js（手册 §8.8，7 项）
 *   - 零容差：第 7 项所有比较严格相等
 *   - D1：凭证级勾稽改为比对凭证明细行（voucherChecks），不再按费率还原、不强制 diff=0、不按比例分摊合开票
 *   - D2：第 3 项抵扣口径由 deduction.js 统一给出（调用方算一次传 ctx.deduction）
 * 口径：config/rules/closure.json（R.closure）
 */
const { need, needArr, needObj, str, cents, startsAny } = require('./_kit');
const { deductionState } = require('./deduction');

const VERSION = 'closure-v3.0';
const W = 'closure.json';

const sumSide = (lines, side, pred) => lines.reduce((s, l) => s + (pred(l) ? (cents(side === 'debit' ? (l.debitCents ?? l.debit_cents) : (l.creditCents ?? l.credit_cents)) || 0) : 0), 0);
const codeOf = l => str(l.subjectCode || l.subject_code);

/** 计提/结转类同科目一借一贷同额对冲分录（不对应任何单据） */
function nonOaPairs(lines, R) {
  const ex = needArr(R, 'closure.d1.nonOa.excludeMoneyPrefixes', W);
  const used = new Set(); const pairs = [];
  const no = l => l.lineNo ?? l.line_no;
  for (const a of lines) {
    const ad = cents(a.debitCents ?? a.debit_cents) || 0;
    if (!(ad > 0) || startsAny(codeOf(a), ex) || used.has(no(a))) continue;
    const b = lines.find(x => !used.has(no(x)) && no(x) !== no(a) && codeOf(x) === codeOf(a) && (cents(x.creditCents ?? x.credit_cents) || 0) === ad);
    if (!b) continue;
    used.add(no(a)); used.add(no(b));
    pairs.push({ subjectCode: codeOf(a), cents: ad, debitLine: no(a), creditLine: no(b) });
  }
  return pairs;
}

/**
 * 凭证级勾稽（D1：比对凭证明细行）
 * @param {object} v { voucherId, voucherNo, debitCents, lines:[{lineNo,subjectCode,summary,debitCents,creditCents}],
 *                     docs:[{processType, amountCents}] }   docs.amountCents 取占用额（allocation_cents）缺失回落单据金额
 * @param {string} processType 当前单据的流程类型
 */
function voucherCheck(v, processType, R) {
  const D = needObj(R, 'closure.d1', W);
  const lines = v.lines || [];
  const all = v.docs || [];
  const nonLoan = all.filter(d => d.processType !== D.loanProcessType);
  const docs = nonLoan.length ? nonLoan : all;
  const nulls = docs.filter(d => d.amountCents == null).length;
  const oaSum = docs.reduce((s, d) => s + (cents(d.amountCents) || 0), 0);
  const base = { voucherId: v.voucherId, voucherNo: v.voucherNo, debitCents: cents(v.debitCents), oaSumCents: oaSum,
    oaCount: docs.length, loanExcluded: all.length - docs.length, oaNullAmount: nulls, comparable: nulls === 0, nonOaCents: 0, mode: 'debit' };
  if (nulls) return { ...base, comparedCents: null, diff: null };
  let mode = 'debit'; let compared = cents(v.debitCents) || 0;
  if (processType === D.receipt.processType) {
    const recv = sumSide(lines, 'credit', l => D.receipt.receivableSubjects.includes(codeOf(l)));
    const plat = lines.filter(l => D.receipt.platformFee.subjects.includes(codeOf(l)) && D.receipt.platformFee.summaryKeywords.some(k => str(l.summary).includes(k)));
    mode = 'receipt_lines';
    compared = plat.length && recv ? recv - sumSide(plat, 'debit', () => true) : null;
  } else if (processType === D.invoice.processType) {
    const has = lines.some(l => D.invoice.receivableSubjects.includes(codeOf(l)));
    if (has) { mode = 'invoice_receivable'; compared = sumSide(lines, 'debit', l => D.invoice.receivableSubjects.includes(codeOf(l))); }
  } else if (processType === D.salary.processType && lines.some(l => startsAny(codeOf(l), D.salary.withholdingPrefixes))) {
    mode = 'salary_cash';
    compared = sumSide(lines, 'credit', l => D.salary.cashSubjects.includes(codeOf(l)));
  }
  if (compared == null) return { ...base, mode, comparedCents: null, diff: null };
  let diff = compared - oaSum;
  let nonOaCents = 0; let nonOaRows = [];
  if (mode === 'debit' && diff !== 0) {
    const pairs = nonOaPairs(lines, R);
    const t = pairs.reduce((s, p) => s + p.cents, 0);
    if (t > 0 && compared - t - oaSum === 0) { nonOaCents = t; nonOaRows = pairs; diff = 0; }
  }
  return { ...base, mode, comparedCents: compared, diff, nonOaCents, nonOaRows };
}

/**
 * @param {object} ctx { oa, invoices, voucher:{boundCount,postedCount,draftStatus,checks}, writeback, deduction?, sharedGroup? }
 */
function evaluate(ctx, R) {
  const C = needObj(R, 'closure', W);
  for (const k of ['collectedCode', 'postedDraftStatus', 'formalInvoiceTypes', 'nonBlockingKeys']) need(C, k, W);
  const ctripType = need(R, 'processClassify.ctripReportType', 'process-classify.json');
  const M = key => {
    const c = needArr(C, 'checks', W).find(x => x.key === key);
    if (!c) throw new Error(`closure.json#checks 未登记 ${key}`);
    return { no: c.no, key, label: c.label };
  };
  const oa = ctx.oa || {};
  const invoices = ctx.invoices || [];
  const voucher = ctx.voucher || {};
  const wb = ctx.writeback || {};
  const checks = [];
  const skip = oa.need === false && oa.needVoucher === true;

  checks.push({ ...M('invoice_relation'), ok: skip || invoices.length > 0,
    detail: { count: invoices.length, confirmed: invoices.filter(i => i.relationConfirmed).length, skipped: skip } });
  const notCollected = invoices.filter(i => i.collectionStatus !== C.collectedCode);
  checks.push({ ...M('yishui_collected'), ok: skip || (invoices.length > 0 && notCollected.length === 0),
    detail: { notCollected: notCollected.map(i => i.invoiceNo).slice(0, 10), skipped: skip } });
  const ded = ctx.deduction || deductionState(invoices, R);
  checks.push({ ...M('deduction_confirmed'), ok: skip || (invoices.length > 0 && ded.ok),
    detail: { missing: ded.missingCount, conflict: ded.conflictCount, unregistered: ded.unregisteredCount, missingNos: ded.missingNos } });
  const bound = (voucher.boundCount || 0) > 0 || (voucher.postedCount || 0) > 0 || voucher.draftStatus === C.postedDraftStatus;
  checks.push({ ...M('voucher_bound'), ok: bound,
    detail: { boundCount: voucher.boundCount || 0, postedCount: voucher.postedCount || 0, draftStatus: voucher.draftStatus || null } });
  checks.push({ ...M('voucher_posted'), ok: (voucher.postedCount || 0) > 0, detail: { postedCount: voucher.postedCount || 0 } });
  // 回写：没关联凭证 = 「还没到这一步」（skipped），不是「已完成」。ok 仍给 true 只为不让闭环在这里重复阻断
  // （voucher_bound 已先拦），但 detail 明确标出 skipped / applicable，展示层据此显示「未到/不适用」灰点。
  checks.push({ ...M('yishui_written_back'), ok: wb.required === false ? true : !!wb.ok,
    detail: { required: wb.required !== false, applicable: wb.required !== false, skipped: wb.required === false, pending: wb.pendingCount || 0, pendingNos: wb.pendingNos || [] } });

  // 7 三方金额一致（严格相等）
  const formal = invoices.filter(i => C.formalInvoiceTypes.includes(i.invoiceType));
  const counted = invoices.filter(i => !C.formalInvoiceTypes.includes(i.invoiceType));
  const t0Cents = formal.reduce((s, i) => s + (cents(i.totalCents) || 0), 0);
  const fieldSub = oa.subsidyCents == null ? null : cents(oa.subsidyCents, '补助总金额');
  const subsidy = fieldSub != null && fieldSub > 0 ? fieldSub : (t0Cents > 0 ? t0Cents : fieldSub);
  const subsidySource = fieldSub != null && fieldSub > 0 ? 'field' : (t0Cents > 0 ? 't0_fallback' : (fieldSub != null ? 'field_zero' : null));
  const shared = counted.some(i => i.shared === true);
  let oaNet = oa.amountCents == null ? null : cents(oa.amountCents, 'OA 金额') - (subsidy || 0);
  let invTotal = counted.reduce((s, i) => s + (cents(i.totalCents) || 0), 0);
  let compareMode = 'doc';
  if (shared) {           // D1 合开票：按单据组整体比对
    compareMode = 'shared_group';
    const g = ctx.sharedGroup;
    oaNet = g && g.oaNetSumCents != null ? cents(g.oaNetSumCents) : null;
    invTotal = g && g.invoiceSumCents != null ? cents(g.invoiceSumCents) : null;
  }
  const signed = oaNet == null || invTotal == null ? null : oaNet - invTotal;
  const ctripSkip = oa.reportType === ctripType;
  const av = oa.amountVerified || null;
  const shortWaived = oa.invoiceShortWaived || null;
  const shortDeferred = oa.invoiceShortDeferred || null;
  const overCarry = oa.invoiceOverCarry || null;
  const okOaInv = (skip || ctripSkip || !!shortWaived || !!shortDeferred || !!overCarry) ? true : signed === 0;
  const vchChecks = voucher.checks || [];
  const vchBad = vchChecks.filter(c => c.diff != null && c.diff !== 0);
  const vchUnknown = vchChecks.filter(c => c.diff == null);
  const okVch = (skip || invoices.length > 0) && vchChecks.length > 0 && vchBad.length === 0 && vchUnknown.length === 0;
  // 2026-12-14（用户劳务分包进度款实测单）：票额差已人工定性（waived / carry）时，
  //   凭证侧差额不再阻断**单据**闭环。这就是「多出票额结转下期」的正常形态——本期单据办完即闭环，
  //   NCC 凭证继续挂「待补关联」（例：凭证借 74,382 挂单 71,232，多出 3,150 等下次结算单来关联）。
  //   凭证侧自己的关联状态由 voucherQuery 独立计算，不受这里放行影响，所以不会掩盖真实缺口。
  //   未定性的凭证侧差额照旧阻断（走下面的 voucherMismatch）。
  const voucherDiffWaivedBy = (okVch || vchChecks.length === 0) ? null
    : (overCarry ? 'invoice_over_carry' : (shortWaived ? 'invoice_short_waived' : null));
  const okVchFinal = okVch || !!voucherDiffWaivedBy;
  checks.push({ ...M('amount_consistent'), ok: !!av || (okOaInv && okVchFinal),
    detail: {
      amountVerified: av, invoiceShortWaived: shortWaived, invoiceShortDeferred: shortDeferred, invoiceOverCarry: overCarry, voucherDiffWaivedBy,
      oaAmountCents: oa.amountCents ?? null, subsidyCents: subsidy, subsidySource, excludedT0Cents: t0Cents || null,
      oaNetCents: oaNet, excludedDocNoT0: formal.length, compareMode, invoiceTotalCents: invTotal,
      diffOaInvoice: signed == null ? null : Math.abs(signed), diffOaInvoiceSigned: signed,
      invoiceCompared: !skip, ctripSkip, voucherChecks: vchChecks,
      nonOaCents: vchChecks.reduce((s, c) => s + (c.nonOaCents || 0), 0) || null,
      voucherMismatch: vchBad.map(c => ({ voucherId: c.voucherId, voucherNo: c.voucherNo, diff: c.diff, mode: c.mode, debitCents: c.debitCents, comparedCents: c.comparedCents, oaSumCents: c.oaSumCents, oaCount: c.oaCount })),
      voucherUnknown: vchUnknown.map(c => ({ voucherNo: c.voucherNo, oaNullAmount: c.oaNullAmount, mode: c.mode })),
      toleranceCents: 0,
    } });

  const nb = C.nonBlockingKeys;
  for (const c of checks) if (nb.includes(c.key)) c.blocking = false;
  const failed = checks.filter(c => !c.ok && c.blocking !== false).map(c => c.key);
  const advisory = checks.filter(c => !c.ok && c.blocking === false).map(c => c.key);
  return { checks, closed: failed.length === 0, failed, advisory, version: VERSION };
}

module.exports = { evaluate, voucherCheck, nonOaPairs, VERSION };
