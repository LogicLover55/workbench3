'use strict';
/**
 * 人工核实 · 诊断上下文（只读，2026-12-23）
 *
 * 用户反馈：原「人工核实金额」只有一个输入框，「定性差额」又是另一个按钮，用户面对一张卡住的单
 * 不知道该点哪个、点了会发生什么。本次把两个入口并成一个「人工核实」面板：
 *   ① 先给出诊断（单据金额及来源 / 发票合计 / 凭证或草稿分摊 / 差额方向与金额 / 未过闭环项 / 未决异常 / 共票组）；
 *   ② 按诊断给出可用裁定（以凭证或批准额为准 / 差额无需发票 / 后续补票 / 多出票额结转下期 /
 *      修正单据金额 / 仅留痕 / 撤销已有人工裁定），不适用或冲突的选项置灰并说明原因；
 *   ③ 每个选项带「影响预览」：用 P2 纯规则（closure.evaluate + status.compute）在内存里模拟裁定后的
 *      校验通过与状态变化，不落库、不写任何东西。
 *
 * 只读：经 rt().repo 走只读连接与 v3_ 视图，不写库、不连外部系统。
 */
const N = require('../../domain/rules');
const { rt } = require('./_runtime');
const sm = require('./statusModel');

const WAIVER_TYPES = ['invoice_short_waived', 'invoice_short_deferred', 'invoice_over_carry'];
const DECISION_LABEL = {
  amount_verified: '以凭证/批准额为准（人工核实金额）',
  invoice_short_waived: '差额无需发票',
  invoice_short_deferred: '后续补票',
  invoice_over_carry: '多出票额结转下期',
  manual_no_action: '人工结单（无需处理）',
};

function sourceLabel(source, R) {
  const A = (R && R.oaAmount) || {};
  if (source === 'title') return (A.title && A.title.label) || '标题金额';
  if (source === 'form') return A.formStoredLabel || '表单金额';
  if (source === 'manual') return '人工补录';
  return '无';
}

/** 在内存里模拟一次裁定：重算闭环与状态（纯函数，不落库） */
function simulate(ctx, R, patch) {
  const sim = Object.assign({}, ctx, {
    oa: Object.assign({}, ctx.oa, (patch && patch.oa) || {}),
  });
  sim.closure = N.closure.evaluate(sim, R);
  const c7 = (sim.closure.checks || []).find(x => x.key === 'amount_consistent');
  const d7 = (c7 && c7.detail) || {};
  sim.coverage = {
    compared: d7.invoiceCompared !== false && !d7.ctripSkip,
    invoiceCents: d7.invoiceTotalCents == null ? null : Number(d7.invoiceTotalCents),
    oaNetCents: d7.oaNetCents == null ? null : Number(d7.oaNetCents),
    diffCents: d7.diffOaInvoiceSigned == null ? null : Number(d7.diffOaInvoiceSigned),
    waived: !!sim.oa.invoiceShortWaived, deferred: !!sim.oa.invoiceShortDeferred, carry: !!sim.oa.invoiceOverCarry,
    toleranceCents: R.closure.toleranceCents,
  };
  sim.status = N.status.compute(sim, R);
  return sim;
}

function impactOf(ctx, R, sim) {
  const states = (R.status && R.status.states) || {};
  const stLabel = s => (states[s] && states[s].label) || s;
  const labelOf = k => ((ctx.closure.checks || []).find(c => c.key === k) || {}).label || k;
  const before = new Set(ctx.closure.failed || []);
  const after = new Set(sim.closure.failed || []);
  const willPass = [...before].filter(k => !after.has(k)).map(labelOf);
  const willStillFail = [...after].map(labelOf);
  const fromStatus = ctx.status.status; const toStatus = sim.status.status;
  // 「可生成凭证」的状态码不写死：取 status.json#flow.voucherAbsent 的状态（与 status.compute 同源）
  const voucherAbsentState = (R.status && R.status.flow && R.status.flow.voucherAbsent && R.status.flow.voucherAbsent[0]) || null;
  const bits = [`状态：${stLabel(fromStatus)} → ${stLabel(toStatus)}`];
  if (willPass.length) bits.push('将通过校验：' + willPass.join('、'));
  if (willStillFail.length) bits.push('仍卡在：' + willStillFail.join('、'));
  return {
    fromStatus, fromStatusLabel: stLabel(fromStatus),
    toStatus, toStatusLabel: stLabel(toStatus),
    willPass, willStillFail,
    canGenerateVoucher: !!voucherAbsentState && toStatus === voucherAbsentState,
    effect: bits.join('；'),
  };
}

function context(oaId) {
  const id = Number(oaId);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error('oaId 非法'), { code: 'PARAM_INVALID' });
  }
  const { repo, R } = rt();
  const doc = repo.get('SELECT id, doc_no, title, process_type, project, applicant, business_scope FROM v3_oa_document WHERE id=?', [id]);
  if (!doc) throw Object.assign(new Error(`单据不存在：${id}`), { code: 'NOT_FOUND' });
  const ctx = sm.ctxOf(id);
  if (!ctx) throw Object.assign(new Error(`单据不在本期范围或缺少上下文：${id}`), { code: 'NOT_FOUND' });

  // 发票 / 凭证 / 草稿（读模型里已有现算结果，这里只补展示字段）
  const invoices = (ctx.invoices || []).map(i => ({
    id: i.id, invoiceNo: i.invoiceNo, sellerName: i.sellerName || null, invoiceType: i.invoiceType,
    totalCents: i.totalCents, deductibleCents: i.deductibleCents,
    relationSource: i.relationSource || null, relationConfirmed: !!i.relationConfirmed,
    shared: !!i.shared,
  }));
  const vouchers = repo.all(`SELECT v.id, v.voucher_no, v.fiscal_year, v.period, v.posting_status, v.debit_cents, r.allocation_cents
      FROM v3_oa_voucher_relation_active r JOIN v3_ncc_voucher_active v ON v.id=r.voucher_id
      WHERE r.oa_id=? ORDER BY v.fiscal_year, v.period, v.voucher_no`, [id]).map(v => ({
    id: v.id, voucherNo: v.voucher_no, fiscalYear: v.fiscal_year, period: v.period,
    postingStatus: v.posting_status, debitCents: v.debit_cents,
    allocationCents: v.allocation_cents == null ? null : v.allocation_cents,
  }));
  const drafts = repo.all(`SELECT id, draft_no, status, total_debit_cents, oa_id, oa_ids FROM v3_voucher_draft WHERE oa_id=?
    UNION
    SELECT v.id, v.draft_no, v.status, v.total_debit_cents, v.oa_id, v.oa_ids
      FROM v3_voucher_draft v, json_each(v.oa_ids) je WHERE je.value=?
    ORDER BY id DESC`, [id, id]).map(d => ({
    id: d.id, draftNo: d.draft_no, status: d.status, totalDebitCents: d.total_debit_cents,
    mainOaId: d.oa_id, merged: !!d.oa_ids && String(d.oa_ids) !== '[]',
  }));

  // 共票组：同发票还挂着哪些单据（只展示，不改组）
  let sharedGroup = null;
  if (ctx.sharedGroup && (ctx.sharedGroup.docIds || []).length > 1) {
    const ids = ctx.sharedGroup.docIds.map(Number);
    const ph = ids.map(() => '?').join(',');
    const rows = repo.all(`SELECT id, doc_no, title, amount_cents, processing_status FROM v3_oa_document WHERE id IN (${ph})`, ids);
    sharedGroup = {
      docIds: ids,
      docs: rows.map(r => {
        const c = sm.ctxOf(r.id);
        return { oaId: r.id, docNo: r.doc_no, title: r.title, amountCents: r.amount_cents, status: c ? c.status.status : r.processing_status };
      }),
      oaNetSumCents: ctx.sharedGroup.oaNetSumCents,
      invoiceSumCents: ctx.sharedGroup.invoiceSumCents,
      invoiceCount: (ctx.sharedGroup.invoiceIds || []).length,
    };
  }

  // 生效中的人工裁定
  const decisionRows = repo.all(`SELECT decision_type, decision_value, note, operator, decided_at FROM v3_manual_decision
    WHERE object_type='oa' AND object_id=?
      AND decision_type IN ('amount_verified','invoice_short_waived','invoice_short_deferred','invoice_over_carry','manual_no_action')
    ORDER BY decided_at DESC, id DESC`, [String(id)]);
  const decisions = decisionRows.map(r => {
    let value = null;
    if (r.decision_value && r.decision_value !== '1') {
      try { value = JSON.parse(r.decision_value); } catch (e) { value = r.decision_value; }
    }
    return {
      decisionType: r.decision_type, label: DECISION_LABEL[r.decision_type] || r.decision_type,
      value, note: r.note || null, operator: r.operator || null, decidedAt: r.decided_at || null,
    };
  });
  const existingTypes = new Set(decisions.map(d => d.decisionType));

  // 未决异常：单据级 + 挂在本单发票上的
  const invNos = new Set((ctx.invoices || []).map(i => String(i.invoiceNo)));
  const exceptions = ctx.statusView.terminal ? [] : sm.exceptionModel().open
    .filter(e => (e.object_type === 'oa' && String(e.object_id) === String(id)) || (e.object_type === 'invoice' && invNos.has(String(e.object_id))))
    .map(e => ({ type: e.exception_type, reason: e.reason, status: e.status, objectType: e.object_type, objectId: e.object_id }));

  const cov = ctx.coverage || {};
  // 没有发票（invoice_relation 未通过）或口径未比对时，不给差额方向——否则会把「没挂票」误报成「票少于单据」
  const comparable = (ctx.invoices || []).length > 0 && cov.compared !== false && cov.diffCents != null;
  const diffCents = comparable ? Number(cov.diffCents) : null;
  const direction = diffCents == null ? null : (diffCents > 0 ? 'short' : (diffCents < 0 ? 'over' : 'equal'));
  const waiverConflict = (allowTypes) => decisions.find(d => WAIVER_TYPES.includes(d.decisionType) && !allowTypes.includes(d.decisionType)) || null;
  const options = [];

  // ① 以凭证 / 批准额为准（原「人工核实金额」）
  {
    const sim = simulate(ctx, R, { oa: { amountVerified: { note: '(预览)', operator: 'preview', decidedAt: '' } } });
    const firstAlloc = vouchers.find(v => v.allocationCents != null);
    options.push({
      kind: 'verify_basis', label: '以凭证 / 批准额为准（人工核实金额）',
      description: '确认凭证或实际批准额才是对的：豁免闭环「三方金额一致」校验。不改单据金额、不动发票与凭证，可撤销。',
      decisionType: 'amount_verified', needNote: true, available: true, disabledReason: null,
      defaultBasis: vouchers.length ? 'voucher' : 'approved',
      defaultBasisCents: vouchers.length ? ((firstAlloc && firstAlloc.allocationCents) || ctx.oa.amountCents || null) : (ctx.oa.amountCents || null),
      existing: decisions.find(d => d.decisionType === 'amount_verified') || null,
      impact: impactOf(ctx, R, sim),
    });
  }

  // ② 差额无需发票 / 后续补票（票少于单据，signed > 0）
  for (const [kind, type, label, desc] of [
    ['waive_short', 'invoice_short_waived', '差额无需发票（不再补票，按发票金额结单）',
      '确认差额不需要发票：单据按发票金额闭环，不再催补票。会关闭票额类未决异常。'],
    ['defer_short', 'invoice_short_deferred', '后续补票（先按现票入账，剩余留流程待补）',
      '确认差额后续会补票：先按现有发票入账，剩余差额留在流程里，补票到后再生成补差凭证。'],
  ]) {
    const conflict = waiverConflict([type]);
    const isShort = direction === 'short';
    const sim = simulate(ctx, R, { oa: { [type === 'invoice_short_waived' ? 'invoiceShortWaived' : 'invoiceShortDeferred']: { note: '(预览)', operator: 'preview', decidedAt: '' } } });
    options.push({
      kind, label, description: desc,
      decisionType: type, needNote: true,
      available: isShort && !conflict,
      disabledReason: !isShort
        ? (direction == null ? '当前没有可比的发票合计' : (direction === 'over' ? '当前是票多于单据，不适用' : '当前没有票额差'))
        : (conflict ? `已有「${conflict.label}」裁定，同一差额只能有一个结论，请先撤销` : null),
      conflict: conflict ? { decisionType: conflict.decisionType, label: conflict.label, note: conflict.note } : null,
      impact: impactOf(ctx, R, sim),
    });
  }

  // ③ 多出票额结转下期（票多于单据，signed < 0）
  {
    const type = 'invoice_over_carry';
    const conflict = waiverConflict([type]);
    const isOver = direction === 'over';
    const sim = simulate(ctx, R, { oa: { invoiceOverCarry: { note: '(预览)', operator: 'preview', decidedAt: '' } } });
    options.push({
      kind: 'carry_over', label: '多出票额结转下期（本期单据闭环，凭证挂待关联）',
      description: '确认多出的票额留到下次结算再关联：本期单据闭环，凭证侧差额不再阻断（凭证仍显示待关联）。',
      decisionType: type, needNote: true,
      available: isOver && !conflict,
      disabledReason: !isOver
        ? (direction == null ? '当前没有可比的发票合计' : (direction === 'short' ? '当前是票少于单据，不适用' : '当前没有多出票额'))
        : (conflict ? `已有「${conflict.label}」裁定，同一差额只能有一个结论，请先撤销` : null),
      conflict: conflict ? { decisionType: conflict.decisionType, label: conflict.label, note: conflict.note } : null,
      impact: impactOf(ctx, R, sim),
    });
  }

  // ④ 修正单据金额（金额取错，非豁免）
  {
    const cur = ctx.oa.amountCents == null ? null : Number(ctx.oa.amountCents);
    const invCents = cov.invoiceCents == null ? null : Number(cov.invoiceCents);
    const suggested = (invCents != null && invCents !== cur) ? invCents : cur;
    const blockedByVerified = existingTypes.has('amount_verified');
    const avail = cur != null && !blockedByVerified;
    let sim = ctx;
    if (avail && suggested != null) sim = simulate(ctx, R, { oa: { amountCents: suggested } });
    options.push({
      kind: 'fix_amount', label: '修正单据金额（金额取错时）',
      description: '单据金额本身取错了：把单据金额改成正确金额后按新金额重新校验（不是豁免）。不改发票与凭证，留审计记录。',
      decisionType: null, needNote: true,
      available: avail,
      disabledReason: cur == null ? '单据金额缺失，请先用「补录金额」' : (blockedByVerified ? '已有人工核实金额裁定，请先撤销再修正金额' : null),
      suggestedAmountCents: suggested,
      impact: impactOf(ctx, R, sim),
    });
  }

  // ⑤ 仅留痕（只关异常，不改闭环口径）
  {
    options.push({
      kind: 'ack', label: '仅人工核实留痕（关闭未决异常，不改闭环口径）',
      description: '只把未决异常记录标为已核实并留下审计，不改变金额校验口径，也不改状态。',
      decisionType: null, needNote: false,
      available: exceptions.length > 0,
      disabledReason: exceptions.length ? null : '当前没有未决异常可关闭',
      impact: {
        fromStatus: ctx.status.status, fromStatusLabel: impactOf(ctx, R, ctx).fromStatusLabel,
        toStatus: ctx.status.status, toStatusLabel: impactOf(ctx, R, ctx).fromStatusLabel,
        willPass: [], willStillFail: (ctx.closure.failed || []).map(k => ((ctx.closure.checks || []).find(c => c.key === k) || {}).label || k),
        canGenerateVoucher: false,
        effect: '只关闭未决异常记录，不改变闭环口径与状态',
      },
    });
  }

  // ⑥ 撤销已有人工裁定
  {
    const cancellable = decisions.filter(d => d.decisionType !== 'manual_no_action');
    options.push({
      kind: 'cancel', label: '撤销已有人工裁定',
      description: '撤销一条已生效的裁定，恢复系统按原始数据校验；已关闭的票额类异常会重新打开。',
      decisionType: null, needNote: false,
      available: cancellable.length > 0,
      disabledReason: cancellable.length ? null : '当前没有可撤销的人工裁定',
      cancelTypes: cancellable,
      impact: null,
    });
  }

  const states = (R.status && R.status.states) || {};
  return {
    oaId: id, docNo: doc.doc_no, title: doc.title, processType: doc.process_type,
    project: doc.project || null, applicant: doc.applicant || null,
    status: ctx.status.status, statusLabel: (states[ctx.status.status] || {}).label || ctx.status.status,
    statusView: ctx.statusView, done: ctx.statusView.terminal,
    statusReasons: sm.explain(ctx),
    amount: {
      cents: ctx.oa.amountCents == null ? null : Number(ctx.oa.amountCents),
      source: ctx.oa.amountSource || null,
      sourceLabel: sourceLabel(ctx.oa.amountSource, R),
      storedCents: ctx.oa.storedAmountCents == null ? null : Number(ctx.oa.storedAmountCents),
      storedSource: ctx.oa.storedAmountSource || null,
    },
    invoices, invoiceTotalCents: cov.invoiceCents == null ? null : Number(cov.invoiceCents),
    coverage: cov,
    diff: { cents: diffCents, direction, absCents: diffCents == null ? null : Math.abs(diffCents) },
    vouchers, drafts,
    checks: (ctx.closure.checks || []).map(c => ({ key: c.key, label: c.label, ok: !!c.ok, blocking: c.blocking !== false })),
    failedChecks: (ctx.closure.failed || []).map(k => ({ key: k, label: ((ctx.closure.checks || []).find(c => c.key === k) || {}).label || k })),
    exceptions,
    sharedGroup,
    decisions,
    options,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = { context, simulate, DECISION_LABEL, WAIVER_TYPES };
