'use strict';
/**
 * 状态计算（3.0，纯函数）——对应 2.1 rules/status.js（手册 §4.4）
 *   输入已组装的上下文 ctx，输出 {status, nextAction, blockers}。不读库、不写库。
 *   - 状态/动作码全部来自 config/rules/status.json#flow / closureFallback
 *   - 票额覆盖闸门零容差：票少于单据 1 分也停在待补票（除人工定性 waived / amountVerified）
 *   - 抵扣口径（D2）只算一次：ctx.deduction 由调用方用 deduction.deductionState 给出
 */
const { need, needArr, needObj, str, cents } = require('./_kit');
const { deductionState } = require('./deduction');
const { derive } = require('./exceptions');

const VERSION = 'status-v3.0';
const W = 'status.json';

/** 发票是否都已采集到易税 */
function collectionState(invoices, R) {
  const code = need(R, 'status.collection.collectedCode', W);
  const bad = (invoices || []).filter(i => i.collectionStatus !== code);
  return { ok: bad.length === 0, badCount: bad.length, nos: bad.map(i => i.invoiceNo).slice(0, 10) };
}

/** 携程差旅申请单金额为 0 → 无需处理（只对携程生效，其他空金额必须继续挂着） */
function isZeroAmountCtrip(oa, R) {
  const rep = need(R, 'status.processTypeKeys.report', W);
  if (!oa || oa.processType !== rep) return false;
  if (str(oa.reportType) !== need(R, 'processClassify.ctripReportType', 'process-classify.json')) return false;
  return oa.amountCents == null || cents(oa.amountCents) === 0;
}

function compute(ctx, R) {
  const F = needObj(R, 'status.flow', W);
  const A = needObj(R, 'status.actionDefaults', W);
  const oa = ctx.oa || {};
  const invoices = ctx.invoices || [];
  const voucher = ctx.voucher || {};
  const wb = ctx.writeback || {};
  const detail = {};
  const ret = (pair, action, blockers = []) => ({ status: pair[0], nextAction: action == null ? pair[1] : action, blockers, detail, version: VERSION });

  if (oa.businessScope && oa.businessScope !== need(R, 'status.inScopeCode', W)) return ret(F.outOfScope, null, ['out_of_scope']);
  // 2026-12-14：人工结单（「无需处理」）——人工确认这单自己处理完了，系统不再跟踪。
  //   优先级仅次于「不在本期范围」；不参与金额/票/抵扣/凭证任何闸门（决策与审计另存 manual_decision，
  //   可撤销）。原来没有这个出口，只能靠「标记不适用」改 needs_invoice_final，会污染需票判定口径。
  if (oa.manualNoAction) {
    detail.manualNoAction = oa.manualNoAction;
    return ret(F.manualNoAction, null);
  }
  if (isZeroAmountCtrip(oa, R) && invoices.length === 0) {
    detail.zeroAmount = { reportType: oa.reportType, amountCents: oa.amountCents ?? null };
    return ret(F.ctripZero, null, ['ctrip_zero_amount']);
  }
  const skipInvoice = oa.need === false && oa.needVoucher === true;
  if (oa.need === false && !skipInvoice) return ret(F.noInvoiceNeeded, null);

  if (!skipInvoice) {
    if (oa.need === null || oa.need === undefined) {
      return ret(F.needUnknown, oa.needAction === A.classifyManual ? A.classifyManual : A.askManual, ['need_invoice_unknown']);
    }
    if (invoices.length === 0) {
      detail.missingAction = oa.missingAction || A.missingAction;
      if (oa.amountCents == null) detail.amountMissing = true;
      return ret(F.invoiceAbsent, oa.missingAction || A.missingAction, oa.amountCents == null && !oa.amountNotRequired ? ['invoice_absent', 'amount_missing'] : ['invoice_absent']);
    }
    const col = ctx.collection || collectionState(invoices, R);
    detail.invoiceCount = invoices.length;
    if (!col.ok) { detail.collectionBad = col.badCount; detail.collectionNos = col.nos; return ret(F.notCollected, null, ['invoice_not_collected']); }
    // 票额覆盖闸门（零容差）：票少于结算金额 → 待补票
    const cov = ctx.coverage;
    if (cov && cov.compared && cov.diffCents != null) {
      detail.coverage = cov;
      if (cents(cov.diffCents) > 0 && !cov.waived && !cov.deferred && !oa.amountVerified) return ret(F.invoiceShort, null, ['invoice_amount_short']);
    }
    const ded = ctx.deduction || deductionState(invoices, R);
    detail.deduction = ded;
    if (!ded.ok) {
      const b = [];
      if (ded.missingCount) b.push('deduction_missing');
      if (ded.conflictCount) b.push('deduction_type_conflict');
      if (ded.unregisteredCount) b.push('invoice_type_unregistered');
      return ret(F.deduction, null, b);
    }
  }

  // 2026-12-16 票少场景②：差额后续补票——先按现票入账，剩余差额留在流程里待补票。
  //   remaining>0 时：有未入账新票 → 待生成（补差）凭证；没有新票 → 待补票（已入账/待补差额见 detail.deferred）。
  //   草稿正在处理（draft/confirmed/exception/exported）时照常显示草稿步骤，不被这里遮掉。
  if (oa.invoiceShortDeferred && ctx.deferred && ctx.deferred.remainingCents > 0) {
    const dp = ctx.deferred;
    detail.deferred = dp;
    const ad = voucher.activeDraftStatus || null;
    if (ad && needArr(R, 'status.draftPendingStatuses', W).includes(ad)) return ret(F.draftNotExported, null, ['draft_not_exported']);
    if (ad && ad === need(R, 'status.draftExportedStatus', W)) return ret(F.draftNotBound, null, ['draft_not_bound']);
    if (dp.unbookedInvoiceCents > 0) return ret(F.deferredVoucher, null, ['deferred_voucher_pending']);
    return ret(F.deferredShort, null, ['deferred_invoice_short']);
  }

  detail.voucher = { hasDraft: !!voucher.hasDraft, draftStatus: voucher.draftStatus || null, boundCount: voucher.boundCount || 0, postedCount: voucher.postedCount || 0 };
  if (!voucher.hasDraft && !voucher.boundCount && !voucher.postedCount) return ret(F.voucherAbsent, null, ['voucher_absent']);
  if (voucher.hasDraft && needArr(R, 'status.draftPendingStatuses', W).includes(voucher.draftStatus)) return ret(F.draftNotExported, null, ['draft_not_exported']);
  if (voucher.hasDraft && voucher.draftStatus === need(R, 'status.draftExportedStatus', W) && !voucher.boundCount) return ret(F.draftNotBound, null, ['draft_not_bound']);

  detail.writeback = { required: wb.required !== false, pending: wb.pendingCount || 0 };
  if (wb.required !== false && !wb.ok) { detail.writeback.pendingNos = wb.pendingNos || []; return ret(F.writeback, null, ['writeback_pending']); }

  if (ctx.closure && !ctx.closure.closed) {
    const first = ctx.closure.failed[0];
    const mapped = needObj(R, 'status.closureFallback', W)[first] || F.closureDefault;
    detail.closureFailed = ctx.closure.failed;
    return ret(mapped, null, ctx.closure.failed.map(k => `closure:${k}`));
  }
  return ret(F.closed, null);
}

/** 已终结状态清单（status.json#states 中 group=done）：已闭环 / 无需处理 */
function doneStates(R) {
  const st = needObj(R, 'status.states', W);
  return Object.keys(st).filter(k => st[k] && st[k].group === 'done');
}

/** 免票/免流程（无需处理）状态清单（status.json#exemptStates） */
function exemptStates(R) {
  return needArr(R, 'status.exemptStates', W);
}

/** 分摊额只有缺失时才回退单据金额。显式 0 可能是已分摊完的余量。 */
function voucherAllocations(rows, amountCents) {
  return rows.map(v => ({
    voucherId: v.id, voucherNo: v.voucher_no, postingStatus: v.posting_status,
    allocationCents: v.allocation_cents ?? amountCents,
  }));
}

/** 每批单据共享同一份状态元数据。原始异常供审计和同步使用，活动异常只用于展示。 */
function createStatusReader(R) {
  const states = needObj(R, 'status.states', W);
  const done = new Set(doneStates(R));
  const exempt = new Set(exemptStates(R));
  const views = new Map();
  for (const [code, state] of Object.entries(states)) {
    const terminal = done.has(code);
    views.set(code, Object.freeze({
      known: true, terminal, exempt: terminal && exempt.has(code), todo: !terminal && !!state.todo,
    }));
  }
  const unknown = Object.freeze({ known: false, terminal: false, exempt: false, todo: false });
  const viewOf = code => views.get(code) || unknown;
  function evaluate(ctx) {
    const exceptions = derive(ctx, R);
    const status = compute(ctx, R);
    const statusView = viewOf(status.status);
    // 单笔凭证都平衡也可能合计超占。保留独立核查提示，不重新打开单据。
    const activeExceptions = statusView.terminal ? [] : exceptions;
    const auditAlerts = statusView.terminal && !statusView.exempt
      ? exceptions.filter(e => R.exceptions.types[e.type]?.alertAfterClosure === true) : [];
    return { status, statusView, exceptions, activeExceptions, auditAlerts };
  }
  return { viewOf, evaluate };
}

module.exports = { compute, collectionState, isZeroAmountCtrip, deductionState, doneStates, exemptStates, voucherAllocations, createStatusReader, VERSION };
