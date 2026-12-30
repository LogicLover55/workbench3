'use strict';
/**
 * 异常派生（3.0，纯函数）——对应 2.1 rules/exceptions.js（手册 §14.1）
 *   - 只能派生 config/rules/exceptions.json#derivable 登记的类型（派生前逐条校验，未登记即抛错）
 *   - 零容差：抵扣>税额、票面不平、单 vs 票、凭证 vs 单据，差 1 分即派生
 *   - 新增：oa_amount_unsourced（OA 金额只认表单）、deduction_type_conflict / invoice_type_unregistered（D2）
 */
const { need, needArr, needObj, cents, yuan2 } = require('./_kit');
const { deductionOf } = require('./deduction');

const VERSION = 'exception-v3.0';
const W = 'exceptions.json';

function derive(ctx, R) {
  const E = needObj(R, 'exceptions.derive', W);
  const allowed = needArr(R, 'exceptions.derivable', W);
  const out = [];
  const push = e => {
    if (!allowed.includes(e.type)) throw new Error(`异常类型 ${e.type} 未在 exceptions.json#derivable 登记`);
    out.push(e);
  };
  const oa = ctx.oa || {};
  const invoices = ctx.invoices || [];
  const inPool = oa.poolEligible !== false;
  // 抵扣口径默认走 deduction.js（D2）；调用方可注入同一口径的结果（与状态机/闭环共用一次计算）
  const dOf = typeof ctx.deductionOf === 'function' ? ctx.deductionOf : (i => deductionOf(i, R));

  if (oa.need !== false && oa.amountCents == null && !oa.amountNotRequired) {   // 2026-11-26 13:38：无需金额（其他类）不进异常中心
    push(oa.amountUnsourced
      ? { type: 'oa_amount_unsourced', objectType: 'oa', objectId: String(oa.id), reason: 'OA 表单没有可用的金额字段（标题金额不再作为来源），需补抓表单', action: '补抓表单金额' }
      : { type: 'amount_missing', objectType: 'oa', objectId: String(oa.id), reason: '单据金额缺失，需手工补录', action: '补录金额' });
  }

  for (const i of invoices) {
    const d = dOf(i);
    if (d.state === 'missing') push({ type: 'deduction_missing', objectType: 'invoice', objectId: i.invoiceNo, reason: `票面税额 ${yuan2(i.taxCents)} 但易税无可抵扣额`, action: '到易税处理并重取抵扣额' });
    if (d.state === 'conflict') push({ type: 'deduction_type_conflict', objectType: 'invoice', objectId: i.invoiceNo, reason: d.reason, action: '核对票种' });
    if (d.state === 'unregistered') push({ type: 'invoice_type_unregistered', objectType: 'invoice', objectId: i.invoiceNo, reason: d.reason, action: '登记票种口径' });
    const tax = cents(i.taxCents); const ded = cents(i.deductibleCents);
    if (ded != null && tax != null && tax > 0 && ded - tax > 0) {
      push({ type: 'deduction_mismatch', objectType: 'invoice', objectId: i.invoiceNo, reason: `可抵扣额 ${yuan2(ded)} 大于票面税额 ${yuan2(tax)}`, action: '核对票种与认证状态' });
    }
    const tot = cents(i.totalCents); const amt = cents(i.amountCents);
    if (tot != null && amt != null && tax != null && tot - amt - tax !== 0) {
      push({ type: 'invoice_amount_mismatch', objectType: 'invoice', objectId: i.invoiceNo, reason: `价税合计 ${yuan2(tot)} ≠ 不含税 ${yuan2(amt)} + 税 ${yuan2(tax)}`, action: '核对票面' });
    }
    if (inPool && i.sourceType !== E.yishuiSourceType && i.collectionStatus !== E.collectedCode && !i.yishuiId) {
      push({ type: 'invoice_not_in_yishui', objectType: 'invoice', objectId: i.invoiceNo, reason: '发票来自附件或上传，尚未采集到易税', action: '上传并采集到项目' });
    }
  }

  const cov = ctx.coverage || {};
  let coverageHandled = false;
  if (cov.compared && cov.diffCents != null && oa.need !== false && invoices.length > 0) {
    const diff = cents(cov.diffCents);
    // 2026-12-14：票额差的方向一旦进这条分支，就算「已由票额覆盖口径接管」——
    //   原来只有未定性的那半边置 coverageHandled，导致 waived / carry 定性后又从下面
    //   amount_consistent 再推一条 amount_mismatch（同一笔差额报两遍，且定性后仍挂异常）。
    if (diff > 0) {
      coverageHandled = true;
      if (!cov.waived && !cov.deferred && !oa.amountVerified) {
        push({ type: 'invoice_short', objectType: 'oa', objectId: String(oa.id), reason: `票面合计 ${yuan2(cov.invoiceCents)} 比结算金额 ${yuan2(cov.oaNetCents)} 少 ${yuan2(diff)}`, action: '补传发票或确认差额无需票' });
      }
    }
    if (diff < 0) {
      coverageHandled = true;
      // 2026-12-25：人工核实金额（oa.amountVerified）与「结转下期」carry 一样不再挂 invoice_over（与 diff>0 分支对称）
      if (!cov.carry && !oa.amountVerified) {
        push({ type: 'invoice_over', objectType: 'oa', objectId: String(oa.id), reason: `票面合计 ${yuan2(cov.invoiceCents)} 比结算金额 ${yuan2(cov.oaNetCents)} 多 ${yuan2(-diff)}`, action: '确认多出票额结转下期' });
      }
    }
  }

  for (const a of (ctx.attachments || [])) {
    if (a.ocrStatus === E.ocrFailedCode && a.isInvoice === 1) {
      push({ type: 'ocr_failed', objectType: 'attachment', objectId: String(a.id), reason: `${a.fileName} 识别失败`, action: '人工查看原件或到易税侧直接上传' });
    }
  }

  const checks = (ctx.closure && ctx.closure.checks) || [];
  const byKey = Object.fromEntries(checks.map(c => [c.key, c]));
  const c7 = byKey.amount_consistent; const d7 = (c7 && c7.detail) || {};
  const voucherReady = byKey.voucher_bound && byKey.voucher_bound.ok;
  if (c7 && !c7.ok && oa.need !== false && invoices.length > 0 && !d7.ctripSkip) {
    if (d7.diffOaInvoice != null && d7.diffOaInvoice > 0 && !coverageHandled) {
      push({ type: 'amount_mismatch', objectType: 'oa', objectId: String(oa.id), reason: `单据金额 ${yuan2(d7.oaAmountCents)} 与发票合计 ${yuan2(d7.invoiceTotalCents)} 相差 ${yuan2(d7.diffOaInvoice)}`, action: '核对单据金额与发票合计' });
    }
    if (voucherReady) {
      for (const v of (d7.voucherMismatch || [])) {
        push({ type: 'amount_mismatch', objectType: 'voucher', objectId: String(v.voucherId), reason: `凭证第 ${v.voucherNo} 号（${v.mode}）比对额 ${yuan2(v.comparedCents)}，挂账 ${v.oaCount} 张单据合计 ${yuan2(v.oaSumCents)}，相差 ${yuan2(v.diff)}`, action: '核对凭证明细行与单据关系' });
      }
    }
  }
  // 2026-12-15（3 处防重复拦截 ③）：单据累计占用超过单据金额。
  //   占用 = 该单据挂在各现存凭证上的分摊额之和（allocation_cents，缺省回退单据金额）。
  //   同一单据被两张凭证都按全额挂（12 期 660 元 1 号/11 号重复挂 OA 765）就靠这条兜底挂出。
  //   开票流程一单两张（37 号发票 + 38 号应承担税金，808 实测两张都按单据全额挂）属槽位设计 → 按开票流程类型豁免。
  const allocs = (ctx.voucher && ctx.voucher.allocations) || [];
  const invProc = R.closure && R.closure.d1 && R.closure.d1.invoice && R.closure.d1.invoice.processType;
  if (oa.need !== false && oa.amountCents != null && allocs.length && oa.processType !== invProc) {
    const allocSum = allocs.reduce((s, a) => s + (Number(a.allocationCents) || 0), 0);
    const oaAmt = cents(oa.amountCents);
    if (allocSum - oaAmt > 0) {
      push({ type: 'oa_voucher_over_alloc', objectType: 'oa', objectId: String(oa.id),
        reason: `单据金额 ${yuan2(oaAmt)}，被 ${allocs.length} 张凭证（第 ${allocs.map(a => a.voucherNo).join('、')} 号）累计占用 ${yuan2(allocSum)}，超出 ${yuan2(allocSum - oaAmt)}`,
        action: '核对凭证挂单关系：作废重复凭证或解除多余单据占用' });
    }
  }
  return out;
}

function typeLabel(type, R) {
  const t = needObj(R, 'exceptions.types', W)[type];
  return t ? t.label : need(R, 'labels.defaults.unknown', 'labels.json');
}

module.exports = { derive, typeLabel, VERSION };
