'use strict';
/**
 * 凭证草稿渲染（3.0，纯函数，禁 IO）——对应 2.1 rules/voucherRender.js
 *
 * 与 2.1 的口径差异（全部来自 2026-11-25 用户裁决，见 reports 下 P2 实施说明）：
 *   - 零容差：借贷、单据 vs 发票、结算 vs 发票一律严格相等；2.1 的「差额按补助并入」「票多于单只警告」改为转人工阻断
 *   - D2：抵扣额走 deduction.js（可抵扣票种白名单）
 *   - D5：开票缺税额不按 9% 倒算；应承担税金不按 7%/2% 拆附加税（要求 OA 给出三项明细）；
 *         社保/工资等需拆行的转账缺明细即阻断；付款科目是按表单推出来的父科目（payableVerified=false）即阻断；
 *         收工程款不按 ÷(1−平台费率) 还原总额，必须有收款总额与各项管理费的源数据，并与 OA 净额严格勾稽（D1）
 *   - D6：借款例外人员/单位读 config/rules/loan.json
 *   - F-006：附单据数按 voucher-render.json#attachment
 *   - 制单日期：生成当天由调用方传 p.today（纯函数不取系统时间）；收工程款例外取 OA 发起日期（F-318）
 *
 * 口径：R.voucherRender / R.loan / R.voucherCheck / R.deduction；模板 p.tpl（config/voucher-templates/*.json）
 */
const K = require('./_kit');
const { need, needArr, needObj, re, str, cents, fmt, yuanText, yuan2 } = K;
const { resolveCostSubject } = require('./voucher');
const { deductionOf } = require('./deduction');
const { isOrgName } = require('./processClassify');

const VERSION = 'voucher-render-v3';
const W = 'voucher-render.json';
const VR = (R, k) => need(R, `voucherRender.${k}`, W);

const fail = (blockers, warnings = [], extra = {}) => ({ ok: false, blockers, warnings, lines: [], ...extra });
const total = (lines, side) => lines.reduce((s, l) => s + (l.side === side ? l.amountCents : 0), 0);

function monthOf(dateStr, R) {
  const m = str(dateStr).match(re(VR(R, 'datePattern')));
  return m ? { year: Number(m[1]), period: `${m[1]}-${m[2]}` } : null;
}

function dedBlocker(doc, invs, R) {
  const bad = invs.map(i => [i, deductionOf(i, R)]).filter(([, d]) => d.state !== 'ok');
  if (!bad.length) return null;
  const st = bad[0][1].state;
  const code = st === 'missing' ? 'deduction_missing' : st === 'conflict' ? 'deduction_type_conflict' : 'invoice_type_unregistered';
  return { code, oaId: doc.oaId, message: `单据 ${doc.docNo} 有 ${bad.length} 张票抵扣额不可用：${bad.map(([i, d]) => `${i.invoiceNo} ${d.reason}`).slice(0, 3).join('；')}` };
}

/** 报销摘要词：变体决定大类，零星按事由关键词 */
function expenseWord(doc, variantKey, R) {
  const words = needObj(R, 'voucherRender.expenseWords', W);
  if (words[variantKey]) return words[variantKey];
  const reason = str(doc.reason);
  for (const [k, v] of Object.entries(needObj(R, 'voucherRender.miscWords', W))) if (reason.includes(k)) return v;
  let w = reason;
  for (const s of needArr(R, 'voucherRender.expenseWordStrip', W)) w = w.split(s).join('');
  return w.slice(0, VR(R, 'expenseWordMaxLen')) || VR(R, 'expenseWordDefault');
}

function settleCategory(title, variantLabel, R) {
  const t = str(title);
  const alias = needObj(R, 'voucherRender.settleCatAlias', W);
  for (const c of needArr(R, 'voucherRender.settleCats', W)) if (t.includes(c)) return alias[c] || c;
  return str(variantLabel || VR(R, 'settleCatDefault')).replace(re(VR(R, 'settleCatTrimPattern')), '');
}

function expenseSubject(doc, variant, costMap, R) {
  const first = (variant.lines || [])[0] || {};
  if (first.subjectFrom === need(R, 'voucherCheck.subjectFromCostItem', 'voucher-check.json')) {
    const r = resolveCostSubject({ costItems: doc.costItems || [], reason: doc.reason || '', costMap }, R);
    return r ? { subjectCode: r.subjectCode, subjectName: r.subjectName, resolvedBy: r.resolvedBy } : null;
  }
  if (!first.subjectCode) return null;
  return { subjectCode: str(first.subjectCode), subjectName: first.subjectName || '', resolvedBy: 'template' };
}

function chooseDebitOf(tpl, variant) {
  if (!tpl) return null;
  const v = variant || tpl.default || null;
  const cd = (v && v.chooseDebit) || tpl.chooseDebit || null;
  return cd && Array.isArray(cd.options) && cd.options.length ? cd : null;
}
function isUnmatched(variant) { return !variant || !Array.isArray(variant.lines) || !variant.lines.length; }

/** 按用户手选的 option 合成分包变体（借成本 + 借进项税 + 贷应付） */
function variantFromChoice(tpl, choiceKey, R) {
  const cd = chooseDebitOf(tpl, null);
  if (!cd || !choiceKey) return null;
  const o = cd.options.find(x => x && x.key === choiceKey);
  if (!o || !o.subjectCode || !o.creditCode) return null;
  const vat = needObj(R, 'voucherRender.subjects.vat', W);
  const cf = VR(R, 'defaultCashflow');
  return {
    key: `chosen_${o.key}`, label: o.word || o.label || o.key, chosen: true, summarySuffix: o.summarySuffix || undefined,
    lines: [
      { side: 'debit', subjectCode: str(o.subjectCode), subjectName: o.subjectName || '', amountFrom: 'cost_net', aux: { cashFlow: cf }, requireAux: ['cashFlow'] },
      { side: 'debit', subjectCode: vat.code, subjectName: vat.name, amountFrom: 'vat_deductible', skipIfZero: true, aux: { cashFlow: cf }, requireAux: ['cashFlow'] },
      { side: 'credit', subjectCode: str(o.creditCode), subjectName: o.creditName || '', amountFrom: 'invoice_total', aux: { counterparty: true }, requireAux: ['counterparty'] },
    ],
  };
}

/* ------------------------------ 报销 ------------------------------ */
function renderExpense(docs, p, R) {
  const variant = p.variant || {};
  const S = needObj(R, 'voucherRender.summary', W);
  const vat = needObj(R, 'voucherRender.subjects.vat', W);
  const cf = VR(R, 'defaultCashflow');
  // 2026-12-28 用户裁决（车辆）+ 2026-12-30 用户裁决（招待费）：voucher-render.json#expenseDocAggregate 列出的变体按单据汇总出行
  const aggKeys = needArr(R, 'voucherRender.expenseDocAggregate.variants', W);
  const lines = []; const warnings = []; const blockers = [];
  let invCount = 0; let dedTotal = 0; let oaTotal = 0; let offsetTotal = 0; let reserveTotal = 0; let borrowPerson = null;

  for (const doc of docs) {
    // 2026-12-08：合并报销按「每张单据」自己的费用类型取科目和摘要词。
    //   调用方（voucherDraftService#renderDraft）已逐单挂 variantKey / variantLine；
    //   没挂（单张生成、或非报销模式）时退回整张凭证的 variant，行为与原来一致。
    const dv = doc.variantKey ? { key: doc.variantKey, label: doc.variantLabel || '', lines: doc.variantLine ? [doc.variantLine] : [] } : variant;
    const subj = expenseSubject(doc, dv, p.costMap, R);
    if (!subj) { blockers.push({ code: 'subject_unresolved', oaId: doc.oaId, message: `单据 ${doc.docNo} 零星科目解析不出` }); continue; }
    const invs = doc.invoices || [];
    if (!invs.length) { blockers.push({ code: 'no_invoice', oaId: doc.oaId, message: `单据 ${doc.docNo} 没有已关联发票` }); continue; }
    const db = dedBlocker(doc, invs, R);
    if (db) { blockers.push(db); continue; }
    const amount = cents(doc.amountCents, 'OA 金额');
    if (amount == null) { blockers.push({ code: 'amount_missing', oaId: doc.oaId, message: `单据 ${doc.docNo} 没有表单金额` }); continue; }
    const offset = cents(doc.offsetCents, '冲借款额') || 0;
    if (offset < 0 || offset > amount) {
      blockers.push({ code: 'offset_out_of_range', oaId: doc.oaId, message: `单据 ${doc.docNo} 冲借款额 ${yuan2(offset)} 超出单据金额 ${yuan2(amount)}，转人工` });
      continue;
    }
    const summary = fmt(S.expense, { applicant: doc.applicant, word: expenseWord(doc, dv.key, R) }) + (offset > 0 ? S.expenseOffsetSuffix : '');
    let firstIdx = -1; let docInv = 0;
    if (aggKeys.includes(str(dv.key))) {
      // 按单据汇总：一单一行成本 + 一行税额（车辆费用/招待费，见 voucher-render.json#expenseDocAggregate）
      const ids = []; let docDed = 0;
      for (const inv of invs) {
        docInv += cents(inv.totalCents, '价税合计') || 0;
        docDed += deductionOf(inv, R).cents;
        ids.push(inv.id);
        invCount++;
      }
      firstIdx = lines.length;
      lines.push({ side: 'debit', kind: 'expense', subjectCode: subj.subjectCode, subjectName: subj.subjectName, resolvedBy: subj.resolvedBy,
        summary, amountCents: docInv - docDed, oaId: doc.oaId, invoiceIds: ids, aux: {}, cf });
      if (docDed > 0) lines.push({ side: 'debit', kind: 'vat', subjectCode: vat.code, subjectName: vat.name, resolvedBy: 'template',
        summary, amountCents: docDed, oaId: doc.oaId, invoiceIds: ids, aux: {}, cf });
      dedTotal += docDed;
    } else {
      for (const inv of invs) {
        const ded = deductionOf(inv, R).cents;
        const tot = cents(inv.totalCents, '价税合计') || 0;
        if (firstIdx < 0) firstIdx = lines.length;
        lines.push({ side: 'debit', kind: 'expense', subjectCode: subj.subjectCode, subjectName: subj.subjectName, resolvedBy: subj.resolvedBy,
          summary, amountCents: tot - ded, oaId: doc.oaId, invoiceIds: [inv.id], aux: {}, cf });
        if (ded > 0) lines.push({ side: 'debit', kind: 'vat', subjectCode: vat.code, subjectName: vat.name, resolvedBy: 'template',
          summary, amountCents: ded, oaId: doc.oaId, invoiceIds: [inv.id], aux: {}, cf });
        docInv += tot; dedTotal += ded; invCount++;
      }
    }
    // 单据金额 vs 发票合计（零容差）：差额只有与表单「补助总金额」严格相等才按补助并入，否则转人工
    const delta = amount - docInv;
    if (delta > 0) {
      const sub = cents(doc.subsidyCents, '补助总金额');
      if (sub !== delta) {
        blockers.push({ code: 'subsidy_unverified', oaId: doc.oaId,
          message: `单据 ${doc.docNo} 发票合计比单据金额少 ${yuan2(delta)}，表单补助总金额为 ${sub == null ? '空' : yuan2(sub)}，不相等，转人工` });
        continue;
      }
      lines[firstIdx].amountCents += delta;
      lines[firstIdx].subsidyCents = delta;
    } else if (delta < 0) {
      blockers.push({ code: 'invoice_exceeds_doc', oaId: doc.oaId, message: `单据 ${doc.docNo} 发票合计比单据金额多 ${yuan2(-delta)}，转人工` });
      continue;
    }
    oaTotal += amount; offsetTotal += offset; reserveTotal += amount - offset;
    if (offset > 0) borrowPerson = borrowPerson || doc.applicant;
  }
  if (blockers.length) return fail(blockers, warnings);
  // 2026-12-08：合并多单时原来给贷方行留空摘要，render() 兜底会把它填成表头的「等N笔」文案，
  //   导致 NCC 分录摘要出现笔数。改为始终取首行摘要，与表头口径（summaryHeader=first_line）一致。
  const creditSummary = lines.length ? lines[0].summary : '';
  if (offsetTotal > 0) {
    const b = needObj(R, 'voucherRender.subjects.borrow', W);
    lines.push({ side: 'credit', kind: 'borrow', subjectCode: b.code, subjectName: b.name, resolvedBy: 'derived', summary: creditSummary, amountCents: offsetTotal, aux: { person: borrowPerson }, cf: null });
  }
  if (reserveTotal > 0) {
    const r = needObj(R, 'voucherRender.subjects.reserve', W);
    lines.push({ side: 'credit', kind: 'reserve', subjectCode: r.code, subjectName: r.name, resolvedBy: 'template', summary: creditSummary, amountCents: reserveTotal, aux: {}, cf: null });
  }
  if (offsetTotal > 0) for (const l of lines) l.cf = null;     // 冲借款不是现金收付，整张不挂现金流
  if (offsetTotal > 0 && reserveTotal > 0) warnings.push({ code: 'mixed_payment', message: `混合支付：冲借款 ${yuan2(offsetTotal)} + 备用金 ${yuan2(reserveTotal)}` });
  return { ok: true, lines, warnings,
    totals: { debit: total(lines, 'debit'), credit: total(lines, 'credit'), ded: dedTotal, oa: oaTotal, offset: offsetTotal, reserve: reserveTotal },
    stats: { invoiceCount: invCount, docCount: docs.length } };
}

/* ------------------------------ 材料/分包结算 ------------------------------ */
/** 按权重分摊整数分（最大余数法：分差有归属、合计严格等于 totalCents）。权重按单据顺序传，并列时靠前者先得。 */
function allocateByWeight(totalCents, weights) {
  const n = weights.length;
  if (!n) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map(w => (totalCents * w) / sum);
  const base = raw.map(x => Math.floor(x));
  let rem = totalCents - base.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, frac: x - base[i] })).sort((a, b) => (b.frac - a.frac) || (a.i - b.i));
  for (let k = 0; k < rem; k++) base[order[k % order.length].i] += 1;
  return base;
}

/**
 * 材料/分包结算渲染。
 * 2026-12-23 一票多单（共票组，voucher-render.json#settleShared）：
 *   - 发票按 id 去重：同一张票挂在多张单据上只计一次（此前合并两单会把整票算两遍 → 合计翻倍）；
 *   - 每张单据按自己的类别变体出借方成本行（调用方按标题类别 pickFor 后挂在 doc.variantCostLine /
 *     doc.variantCreditLine）；没挂（单张生成 / 老调用方）退回整张凭证的 variant，行为不变；
 *   - 整票抵扣额按各单含税金额占比用最大余数法分摊（分差有归属，合计 = 整票抵扣额），
 *     成本行 = 该单含税额 − 该单分摊进项税；进项税仍只出 1 行合计；
 *   - 贷方按「科目 + 辅助」分组：同科目同辅助合并一行（如两单都是 <2万 备用金 → 贷 122111 职工借款一行）；
 *   - 摘要类别不唯一时取 settleCatDefault（"材料"）。
 */
function renderSettle(docs, p, R) {
  const variant = p.variant || {};
  const S = needObj(R, 'voucherRender.summary', W);
  const vat = needObj(R, 'voucherRender.subjects.vat', W);
  const borrow = needObj(R, 'voucherRender.subjects.borrow', W);
  const cf = VR(R, 'defaultCashflow');
  const vLines = variant.lines || [];
  const costLine = vLines.find(l => l.amountFrom === 'cost_net');
  const creditLine = vLines.find(l => l.side === 'credit');
  if (!costLine || !creditLine) return fail([{ code: 'template_unmatched', message: `模板变体「${variant.label || variant.key || '未命名'}」缺费用行或贷方行` }]);
  const blockers = [];
  // 发票按 id 去重（同一张票被多张单据共用时只计一次）
  const seenInv = new Set(); const invsAll = [];
  for (const doc of docs) {
    const invs = doc.invoices || [];
    const db = dedBlocker(doc, invs, R);
    if (db) blockers.push(db);
    for (const inv of invs) {
      const k = inv.id != null ? String(inv.id) : String(inv.invoiceNo || JSON.stringify(inv));
      if (seenInv.has(k)) continue;
      seenInv.add(k); invsAll.push(inv);
    }
  }
  if (!invsAll.length) return fail([{ code: 'no_invoice', message: '结算单没有已关联发票' }]);
  if (blockers.length) return fail(blockers);
  let tot = 0; let ded = 0; const invoiceIds = [];
  for (const inv of invsAll) { tot += cents(inv.totalCents) || 0; const d = deductionOf(inv, R); ded += d.cents || 0; invoiceIds.push(inv.id); }
  const invCount = invsAll.length;
  // 每单的类别变体：调用方按标题类别挂 variantCostLine / variantCreditLine；没挂退回整张凭证的 variant。
  //   注意：挂了但为 null（类别未归类）也算「已按单判定」，不能再退回整张凭证的 variant 猜科目。
  const docVariantOf = (doc) => {
    if (doc && (doc.variantKey || doc.variantLabel || doc.variantCostLine || doc.variantCreditLine)) {
      return { key: doc.variantKey || null, label: doc.variantLabel || '', cost: doc.variantCostLine || null, credit: doc.variantCreditLine || null };
    }
    return { key: variant.key || null, label: variant.label || '', cost: costLine, credit: creditLine };
  };
  for (const doc of docs) {
    const dv = docVariantOf(doc);
    if (!dv.cost || !dv.credit) {
      return fail([{ code: 'template_unmatched', message: `单据 ${doc.docNo || doc.oaId} 的类别「${dv.label || '未归类'}」缺费用行或贷方行` }]);
    }
  }
  const sellers = K.uniq(docs.map(d => d.counterparty || (d.invoices || []).map(i => i.sellerName).filter(Boolean)[0]));
  if (sellers.length !== 1) {
    return fail([{ code: 'counterparty_missing', message: sellers.length > 1 ? `多张票销方不一致（${sellers.join(' / ')}），客商无法确定` : '取不到收款单位（发票销方）' }]);
  }
  const counterparty = sellers[0];
  if (docs.some(d => { const cl = docVariantOf(d).credit; return cl.requireAux && cl.requireAux.includes('counterparty'); })
    && counterparty === VR(R, 'unconfirmedCounterparty')) {
    return fail([{ code: 'counterparty_unconfirmed', message: '收款单位为「未确定」，不能挂应付账款客商辅助' }]);
  }
  const oaSum = docs.reduce((s, d) => s + (cents(d.amountCents) || 0), 0);
  if (docs.some(d => d.amountCents == null)) return fail([{ code: 'amount_missing', message: '结算单缺表单金额' }]);
  if (oaSum !== tot) {
    // 2026-12-16 用户裁决（票少三种情况之③ 不再补票）：已人工定性 waived / carry 时放行，
    //   凭证严格按发票合计入账（发票才是入账依据），不管结算金额；未定性的差额仍零容差阻断。
    // 2026-12-25：人工核实金额（amountVerified）与 waived/carry 同等放行（闭环第 7 项已豁免，渲染不再重复拦）。
    const verified = docs.every(d => d.amountVerified);
    const waivedShort = oaSum > tot && docs.every(d => d.invoiceShortWaived);
    const waivedOver = tot > oaSum && docs.every(d => d.invoiceOverCarry);
    if (!verified && !waivedShort && !waivedOver) {
      return fail([{ code: 'amount_mismatch', message: `单据金额 ${yuan2(oaSum)} 与发票合计 ${yuan2(tot)} 差 ${yuan2(oaSum - tot)}，零容差转人工` }]);
    }
  }
  const sharedCfg = (R.voucherRender && R.voucherRender.settleShared) || {};
  const weights = docs.map(d => cents(d.amountCents) || 0);
  const creditShares = allocateByWeight(tot, weights);       // 合计 = 整票价税合计（oaSum===tot 时逐单等于单据金额）
  const taxShares = allocateByWeight(ded, weights);          // 合计 = 整票抵扣额
  const costShares = creditShares.map((c, i) => c - taxShares[i]);
  const catList = K.uniq(docs.map(d => settleCategory(d.title, docVariantOf(d).label, R)));
  const multiCat = catList.length > 1;
  const cat = multiCat
    ? (sharedCfg.multiCatSummary === 'first' ? catList[0] : VR(R, 'settleCatDefault'))
    : catList[0];
  const suffix = variant.summarySuffix || (p.tpl && p.tpl.summarySuffix) || VR(R, 'settleSuffixDefault');
  const allBorrow = docs.every(d => str(docVariantOf(d).credit.subjectCode) === borrow.code);
  let summary = fmt(S.settle, { counterparty, cat, suffix });
  if (allBorrow) summary += fmt(S.settleBorrowSuffix, { applicant: docs[0].applicant || '' });
  const lines = [];
  // 借方成本行按科目合并：不同类别（如小型机具 5501060401 / 辅材 140302）各一行；同类别多单合并回一行（保持旧行为）
  const costGroups = new Map();
  docs.forEach((doc, i) => {
    const dv = docVariantOf(doc);
    const key = String(dv.cost.subjectCode);
    if (!costGroups.has(key)) costGroups.set(key, { line: dv.cost, amountCents: 0, oaId: doc.oaId, invoiceIds: new Set() });
    const g = costGroups.get(key);
    g.amountCents += costShares[i];
    for (const iid of (doc.invoices || []).map(x => x.id)) if (iid != null) g.invoiceIds.add(iid);
  });
  for (const g of costGroups.values()) {
    lines.push({ side: 'debit', kind: 'expense', subjectCode: g.line.subjectCode, subjectName: g.line.subjectName, resolvedBy: 'template',
      summary, amountCents: g.amountCents, oaId: g.oaId, invoiceIds: g.invoiceIds.size ? [...g.invoiceIds] : invoiceIds, aux: {}, cf });
  }
  if (ded > 0) lines.push({ side: 'debit', kind: 'vat', subjectCode: vat.code, subjectName: vat.name, resolvedBy: 'template', summary, amountCents: ded, oaId: docs[0].oaId, invoiceIds, aux: {}, cf });
  // 贷方按「科目 + 辅助」分组：同科目同辅助合并一行
  const creditGroups = new Map();
  docs.forEach((doc, i) => {
    const cl = docVariantOf(doc).credit;
    const isBorrow = str(cl.subjectCode) === borrow.code;
    const aux = isBorrow ? { person: doc.applicant } : { counterparty };
    const key = `${cl.subjectCode}|${JSON.stringify(aux)}`;
    if (!creditGroups.has(key)) creditGroups.set(key, { cl, isBorrow, aux, amountCents: 0, oaId: doc.oaId });
    creditGroups.get(key).amountCents += creditShares[i];
  });
  for (const g of creditGroups.values()) {
    lines.push({ side: 'credit', kind: g.isBorrow ? 'borrow' : 'payable', subjectCode: g.cl.subjectCode, subjectName: g.cl.subjectName, resolvedBy: 'template',
      summary, amountCents: g.amountCents, oaId: g.oaId, invoiceIds, aux: g.aux, cf: null });
  }
  return { ok: true, lines, warnings: [], totals: { debit: tot, credit: tot, ded, oa: oaSum, offset: 0, reserve: tot }, stats: { invoiceCount: invCount, docCount: docs.length } };
}

/* ------------------------------ 付款 ------------------------------ */
function renderFund(docs, p, R) {
  const variant = p.variant || {};
  const S = needObj(R, 'voucherRender.summary', W);
  const P = needObj(R, 'voucherRender.payment', W);
  const fund = needObj(R, 'voucherRender.subjects.fund', W);
  const company = VR(R, 'internalCounterparty');
  const isReserve = variant.key === VR(R, 'fundReserveVariantKey') || variant.debitAux === false;
  const payees = K.uniq(docs.map(d => d.payee));
  const payee = payees.length === 1 ? payees[0] : null;
  const blockers = [];
  if (!payee && !isReserve) blockers.push({ code: 'payee_missing', message: payees.length > 1 ? `多张付款单收款单位不一致（${payees.join(' / ')}）` : '取不到收款单位（表单「收款单位」为空）' });
  let tot = 0;
  for (const d of docs) {
    const a = cents(d.amountCents, 'OA 金额');
    if (!a) blockers.push({ code: 'amount_missing', oaId: d.oaId, message: `单据 ${d.docNo} 没有表单金额` }); else tot += a;
  }
  if (blockers.length) return fail(blockers);
  // D5：表单科目是按父科目推出来的（本地科目表无此末级，payableVerified=false）→ 阻断，不推父科目
  if (docs[0].payableCode && docs[0].payableVerified === false) {
    return fail([{ code: 'subject_unverified', message: `借方科目 ${docs[0].payableCode} 是按表单父科目推出的末级，本地科目表没有，D5 阻断（同步科目或人工指定后再生成）` }]);
  }
  const debitCode = docs[0].payableCode || variant.debitCode || null;
  const usage = docs[0].usage || variant.label || '';
  if (!debitCode) return fail([{ code: 'subject_unresolved', message: `付款用途「${usage || '未填'}」没有对应的借方科目` }]);
  let debitName = docs[0].payableName || variant.debitName || '';
  if (debitName && str(debitCode).length >= P.leafSuffixMinCodeLen && !re(P.leafNamedPattern).test(debitName)) {
    debitName += P.leafNameSuffix[str(debitCode).slice(-P.leafCodeTailLen)] || '';
  }
  // 2026-12-14：付款摘要优先取表单「摘要」原文（委托付款申请单本就有这一栏，历史凭证摘要即此值）；
  //   表单没填才按模板拼「付{收款单位}{用途}」。备用金调拨单没有该栏，行为保持不变。
  const formSummary = str(docs[0].formSummary);
  const summary = formSummary || (isReserve ? fmt(S.fundReserve, { payee: payee || docs[0].applicant || S.fundReserveDefaultPayee })
    : fmt(S.fund, { payee, usage: usage && !re(S.fundUsageOmitPattern).test(usage) ? usage : '' }));
  const cf = variant.cashFlow === false ? null : VR(R, 'defaultCashflow');
  const lines = [
    { side: 'debit', kind: 'payable', subjectCode: debitCode, subjectName: debitName, resolvedBy: docs[0].payableCode ? 'form' : 'template',
      summary, amountCents: tot, oaId: docs[0].oaId, invoiceIds: [], aux: variant.debitAux === false ? {} : { counterparty: payee }, cf },
    { side: 'credit', kind: 'fund', subjectCode: fund.code, subjectName: fund.name, resolvedBy: 'template',
      summary, amountCents: tot, oaId: docs[0].oaId, invoiceIds: [], aux: { counterparty: company }, cf: null },
  ];
  return { ok: true, lines, warnings: [], totals: { debit: tot, credit: tot, ded: 0, oa: tot, offset: 0, reserve: tot }, stats: { invoiceCount: 0, docCount: docs.length } };
}

/* ------------------------------ 借款（D6） ------------------------------ */
function guessLoanPurpose(title, R) {
  const t = str(title);
  for (const g of needArr(R, 'loan.purposeGuess', 'loan.json')) if (re(g.pattern).test(t)) return g.purpose;
  return '';
}
function cleanPurpose(raw, R) {
  const c = needObj(R, 'loan.purposeClean', 'loan.json');
  let s = str(raw);
  if (!s) return '';
  s = s.replace(re(c.labelPattern), '');
  s = s.split(re(c.sentenceSplitPattern))[0];
  s = s.split(re(c.clauseSplitPattern))[0];
  s = s.replace(re(c.trimPattern, 'g'), '').trim();
  if (s.length > c.maxLen) s = s.slice(0, c.maxLen);
  if (s && !re(c.noSuffixPattern).test(s)) s += c.suffix;
  return s;
}
function wanText(c, R) {
  const A = needObj(R, 'voucherRender.amountText', W);
  const v = cents(c) || 0;
  if (v && v % A.wanCents === 0) return `${v / A.wanCents}${A.wanSuffix}`;
  return `${yuanText(v)}${A.yuanSuffix}`;
}
function auxCompany(sub, R) { return sub && sub.companyAux ? { counterparty: VR(R, 'internalCounterparty') } : {}; }

function fixedRuleLines(d, L, amt, R) {
  const rules = [
    { rule: L.agreement, text: () => fmt(need(R, 'voucherRender.summary.agreement', W), { prefix: L.agreement.summaryPrefix, amount: wanText(amt, R) }), dk: 'fund', ck: 'loan' },
    { rule: L.reserve, text: () => str(L.reserve.summary), dk: 'fund', ck: 'fund' },
  ];
  for (const { rule, text, dk, ck } of rules) {
    if (!rule || !rule.docNoPattern || !rule.debit || !rule.credit) continue;
    if (!re(rule.docNoPattern).test(str(d.docNo))) continue;
    const s = text();
    return [
      { side: 'debit', kind: dk, subjectCode: rule.debit.code, subjectName: rule.debit.name, resolvedBy: 'template', summary: s, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: auxCompany(rule.debit, R), cf: null },
      { side: 'credit', kind: ck, subjectCode: rule.credit.code, subjectName: rule.credit.name, resolvedBy: 'template', summary: s, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: auxCompany(rule.credit, R), cf: null },
    ];
  }
  return null;
}

function renderLoan(docs, p, R) {
  const L = needObj(R, 'loan', 'loan.json');
  for (const k of ['staffSubject', 'companySubjectMap', 'companySubjectDefault', 'thresholdCents', 'creditOver', 'creditUnder', 'selfTransfer', 'agreement', 'reserve', 'staffOnlyKeywords', 'creditForceOverKeywords', 'summary']) need(L, k, 'loan.json');
  const lines = []; const warnings = []; const blockers = [];
  let tot = 0;
  for (const d of docs) {
    const amt = cents(d.amountCents, 'OA 金额');
    if (!amt) { blockers.push({ code: 'amount_missing', oaId: d.oaId, message: `单据 ${d.docNo} 没有表单金额` }); continue; }
    tot += amt;
    const companyRaw = str(d.payeeCompany);
    const company = isOrgName(companyRaw, R) ? companyRaw : '';
    const staffName = company ? '' : (companyRaw || str(d.applicant));
    const purposeField = cleanPurpose(d.loanPurpose, R);
    const purpose = purposeField || guessLoanPurpose(d.title, R);
    const fixed = fixedRuleLines(d, L, amt, R);
    if (fixed) { lines.push(...fixed); continue; }
    const st = L.selfTransfer;
    const selfName = str(d.applicant);
    if ((st.applicants || []).some(n => n && (selfName === n || companyRaw === n || company === n))) {
      const s = fmt(L.summary.single, { target: selfName || company, purpose: purpose || L.summary.defaultPurpose });
      lines.push({ side: 'debit', kind: 'fund', subjectCode: st.debit.code, subjectName: st.debit.name, resolvedBy: 'template', summary: s, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: auxCompany(st.debit, R), cf: null });
      lines.push({ side: 'credit', kind: 'fund', subjectCode: st.credit.code, subjectName: st.credit.name, resolvedBy: 'template', summary: s, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: auxCompany(st.credit, R), cf: null });
      warnings.push({ code: 'self_transfer', message: `${selfName} 本人借款按内部调拨记账（loan.json#selfTransfer），不记职工借款` });
      continue;
    }
    const staffOnly = !!company && L.staffOnlyKeywords.some(k => k && company.includes(k));
    const isStaff = !company || staffOnly;
    let sub; let debitAux; let kind;
    if (isStaff) {
      sub = L.staffSubject; debitAux = d.applicant ? { person: d.applicant } : {}; kind = 'loan';
      if (!d.applicant) blockers.push({ code: 'applicant_missing', oaId: d.oaId, message: `单据 ${d.docNo} 没有申请人，职工借款定不了人员辅助` });
      if (staffOnly) warnings.push({ code: 'staff_forced', message: `${company} 按 loan.json#staffOnlyKeywords 记职工借款` });
      if (staffName && d.applicant && staffName !== d.applicant) warnings.push({ code: 'payee_not_applicant', message: `收款人「${staffName}」与申请人「${d.applicant}」不同；人员辅助仍挂申请人` });
    } else {
      const map = L.companySubjectMap;
      const byP = map.find(m => (m.keywords || []).some(k => k && purpose.includes(k)));
      const byC = map.find(m => (m.keywords || []).some(k => k && company.includes(k)));
      let byCompany;
      if (purposeField) { sub = byP || byC || L.companySubjectDefault; byCompany = !byP && !!byC; }
      else { sub = byC || byP || L.companySubjectDefault; byCompany = !!byC && byC !== byP; }
      debitAux = { counterparty: company }; kind = 'payable';
      if (byCompany) warnings.push({ code: 'subject_by_company', message: `用途「${purpose}」看不出费用类型，按收款单位名称判定为 ${sub.code}` });
    }
    const s = fmt(L.summary.single, { target: isStaff ? (staffName || d.applicant || '') : company, purpose: purpose || L.summary.defaultPurpose });
    const forceOver = L.creditForceOverKeywords.some(k => k && companyRaw.includes(k));
    // 2026-12-27 用户裁决（2a）：收款方是公司（非示例客户G、非本人互转）默认贷方记内行存款（公司付款额口径），
    //   个人收款方仍按单笔金额与 thresholdCents 比较；示例客户G/本人互转沿用上面的 creditForceOverKeywords / selfTransfer。
    const credit = (forceOver || !isStaff || amt > L.thresholdCents) ? L.creditOver : L.creditUnder;
    if (forceOver && amt <= L.thresholdCents) warnings.push({ code: 'credit_forced', message: `收款人「${companyRaw}」按 loan.json#creditForceOverKeywords 不看金额，贷方记 ${credit.code}` });
    else if (!isStaff && amt <= L.thresholdCents) warnings.push({ code: 'credit_company_over', message: `收款方「${company}」是公司，按 2026-12-27 口径贷方默认记 ${credit.code}（个人才按 ${L.thresholdCents / 100} 元阈值）` });
    lines.push({ side: 'debit', kind, subjectCode: sub.code, subjectName: sub.name, resolvedBy: 'template', summary: s, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: debitAux, cf: null });
    lines.push({ side: 'credit', kind: 'fund', subjectCode: credit.code, subjectName: credit.name, resolvedBy: 'template', summary: s, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: auxCompany(credit, R), cf: null });
  }
  if (blockers.length) return fail(blockers, warnings);
  return { ok: true, lines, warnings, totals: { debit: tot, credit: tot, ded: 0, oa: tot, offset: 0, reserve: 0 }, stats: { invoiceCount: 0, docCount: docs.length } };
}

/* ------------------------------ 收工程款（D1 / D5） ------------------------------ */
function renderReceipt(docs, p, R) {
  const tpl = p.tpl || {};
  const S = needObj(R, 'voucherRender.summary', W);
  const fees = needArr(tpl, 'manageFee', 'receipt.json');
  const credit = needObj(tpl, 'credit', 'receipt.json');
  const fund = needObj(tpl, 'debit', 'receipt.json');
  const party = needObj(tpl, 'counterpartyByBook', 'receipt.json')[docs[0].book] || null;
  const blockers = []; const warnings = []; const lines = [];
  if (!party) blockers.push({ code: 'counterparty_missing', message: `账簿「${docs[0].book}」没配收工程款的甲方客商（receipt.json#counterpartyByBook），不猜往来单位` });
  let tot = 0;
  for (const d of docs) {
    const net = cents(d.amountCents, 'OA 金额');
    if (!net) { blockers.push({ code: 'amount_missing', oaId: d.oaId, message: `单据 ${d.docNo} 没有表单金额` }); continue; }
    // D5：收款总额与各项管理费必须来自源数据，不按 ÷(1−费率) 还原、不按比例拆
    const feeVals = fees.map(f => ({ f, v: cents((d.feeCents || {})[f.key], `管理费 ${f.key}`) }));
    const dedFees = feeVals.filter(x => x.f.deductedInOa === true);
    let gross = cents(d.grossCents, '收款总额');
    if (gross == null && tpl.source && tpl.source.grossFromOaNetPlusDeducted === true && dedFees.length && dedFees.every(x => x.v != null)) {
      gross = net + dedFees.reduce((s, x) => s + x.v, 0);       // 源数据相加（OA 净额 + OA 已扣管理费），不是比例推算
    }
    const missing = [gross == null ? '收款总额' : null, ...feeVals.filter(x => x.v == null).map(x => x.f.label)].filter(Boolean);
    if (missing.length) {
      blockers.push({ code: 'receipt_source_missing', oaId: d.oaId, message: `单据 ${d.docNo} 缺源数据：${missing.join('、')}（D5：不按费率推算，补抓后再生成）` });
      continue;
    }
    // D1：OA 净额 = 收款总额 − 计入 OA 扣除的管理费行（严格相等）
    const deducted = dedFees.reduce((s, x) => s + x.v, 0);
    if (gross - deducted !== net) {
      blockers.push({ code: 'receipt_amount_mismatch', oaId: d.oaId, message: `单据 ${d.docNo} 收款总额 ${yuan2(gross)} − 平台类管理费 ${yuan2(deducted)} ≠ OA 净额 ${yuan2(net)}，转人工` });
      continue;
    }
    const feeSum = feeVals.reduce((s, x) => s + x.v, 0);
    if (gross - feeSum <= 0) { blockers.push({ code: 'manage_fee_too_big', oaId: d.oaId, message: `单据 ${d.docNo} 管理费合计不小于收款额` }); continue; }
    tot += gross;
    const summary = fmt(S.receipt, { amount: yuanText(gross) });
    lines.push({ side: 'debit', kind: 'fund', subjectCode: str(fund.code), subjectName: fund.name, resolvedBy: 'template', summary, amountCents: gross - feeSum, oaId: d.oaId, invoiceIds: [], aux: { counterparty: VR(R, 'internalCounterparty') }, cf: null });
    // 现金流与历史三张收款凭证一致（松岭 07期12号 / 09期31号 / 10期25号实抓）：
    //   管理费借方行挂 QAW（购买商品、接受劳务支付的现金），贷方应收账款行挂 QAS（销售商品、提供劳务收到的现金）；
    //   现金流净额 = QAS − QAW = 内行存款借方发生额（货币资金在借方，方向与付款相反）
    for (const { f, v } of feeVals) lines.push({ side: 'debit', kind: 'cost', subjectCode: str(f.code), subjectName: f.name || '', resolvedBy: 'source', summary: fmt(S.receiptFee, { summary, label: f.label }), amountCents: v, oaId: d.oaId, invoiceIds: [], aux: {}, cf: 'QAW' });
    lines.push({ side: 'credit', kind: 'receivable', subjectCode: str(credit.code), subjectName: credit.name, resolvedBy: 'template', summary, amountCents: gross, oaId: d.oaId, invoiceIds: [], aux: party ? { counterparty: party } : {}, cf: 'QAS' });
  }
  if (blockers.length) return fail(blockers, warnings);
  const dates = docs.map(d => str(d.businessDate).slice(0, 10)).filter(Boolean).sort();
  if (!dates.length) return fail([{ code: 'date_missing', message: '收工程款制单日期=OA 发起日期（F-318），单据没有发起日期，阻断' }]);
  return { ok: true, lines, warnings,
    summary: docs.length > 1 ? fmt(S.receiptMerged, { amount: yuanText(tot), n: docs.length }) : fmt(S.receipt, { amount: yuanText(tot) }),
    voucherDate: dates[dates.length - 1],
    totals: { debit: tot, credit: tot, ded: 0, oa: tot, offset: 0, reserve: 0 }, stats: { invoiceCount: 0, docCount: docs.length } };
}

/* ------------------------------ 内部资金转账（F-242 / D5） ------------------------------ */
function transferSummaryOf(d, R) {
  const c = str(d.transferContent);
  if (c) return { text: c, fromField: true };
  let t = str(d.title);
  for (const p of needArr(R, 'voucherRender.transferTitleClean', W)) t = t.replace(re(p), '');
  return { text: t.trim() || d.docNo, fromField: false };
}

function renderTransfer(docs, p, R) {
  const tpl = p.tpl || {};
  const S = needObj(R, 'voucherRender.summary', W);
  const credit = needObj(tpl, 'credit', 'transfer.json');
  const rules = needArr(tpl, 'debitMap', 'transfer.json');
  const splitKw = needArr(R, 'voucherRender.transferSplitRequired.keywords', W);
  const picked = p.variant && p.variant.key ? p.variant : null;
  const lines = []; const warnings = []; const blockers = [];
  let tot = 0;
  for (const d of docs) {
    const amt = cents(d.amountCents, 'OA 金额');
    if (!amt) { blockers.push({ code: 'amount_missing', oaId: d.oaId, message: `单据 ${d.docNo} 没有表单金额` }); continue; }
    tot += amt;
    const content = transferSummaryOf(d, R);
    if (!content.fromField) warnings.push({ code: 'transfer_content_missing', message: `单据 ${d.docNo} 没抓到「款项内容」，摘要暂用标题` });
    const splitHit = splitKw.find(k => content.text.includes(k));
    if (splitHit) {
      const split = Array.isArray(d.splitLines) ? d.splitLines : null;
      if (!split || !split.length) {
        blockers.push({ code: 'transfer_split_required', oaId: d.oaId, message: `「${content.text}」含「${splitHit}」，需按源明细拆行（社保三分项/工资代扣），明细未取到即阻断，不按比例拆（F-242/D5）` });
        continue;
      }
      const sDebit = split.filter(x => x.side !== 'credit').reduce((s, x) => s + cents(x.amountCents), 0);
      const sCredit = split.filter(x => x.side === 'credit').reduce((s, x) => s + cents(x.amountCents), 0);
      if (sDebit - sCredit !== amt) {
        blockers.push({ code: 'transfer_split_mismatch', oaId: d.oaId, message: `「${content.text}」源明细借 ${yuan2(sDebit)} − 代扣 ${yuan2(sCredit)} ≠ 实付 ${yuan2(amt)}，转人工` });
        continue;
      }
      for (const x of split) lines.push({ side: x.side === 'credit' ? 'credit' : 'debit', kind: 'split', subjectCode: str(x.code), subjectName: x.name || '', resolvedBy: 'source', summary: content.text, amountCents: cents(x.amountCents), oaId: d.oaId, invoiceIds: [], aux: x.aux || {}, cf: null });
      lines.push({ side: 'credit', kind: 'fund', subjectCode: str(credit.code), subjectName: credit.name, resolvedBy: 'template', summary: content.text, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: { counterparty: VR(R, 'internalCounterparty') }, cf: null });
      continue;
    }
    let sub = null; let resolvedBy = 'template';
    if (picked) { sub = { code: picked.debitCode, name: picked.debitName || '' }; resolvedBy = 'manual'; }
    else {
      const hit = rules.find(r => (r.keywords || []).some(k => k && content.text.includes(String(k))));
      if (hit) sub = { code: hit.code, name: hit.name || '' };
    }
    if (!sub) {
      return fail([{ code: 'subject_choice_required', message: `款项内容「${content.text}」看不出该记哪个科目，请选择` }], warnings, { needChoice: tpl.chooseDebit || null });
    }
    lines.push({ side: 'debit', kind: 'cost', subjectCode: str(sub.code), subjectName: sub.name, resolvedBy, summary: content.text, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: {}, cf: null });
    lines.push({ side: 'credit', kind: 'fund', subjectCode: str(credit.code), subjectName: credit.name, resolvedBy: 'template', summary: content.text, amountCents: amt, oaId: d.oaId, invoiceIds: [], aux: { counterparty: VR(R, 'internalCounterparty') }, cf: null });
  }
  if (blockers.length) return fail(blockers, warnings);
  const first = transferSummaryOf(docs[0], R).text;
  return { ok: true, lines, warnings, summary: docs.length > 1 ? fmt(S.transferMerged, { first, n: docs.length }) : first,
    totals: { debit: tot, credit: tot, ded: 0, oa: tot, offset: 0, reserve: 0 }, stats: { invoiceCount: 0, docCount: docs.length } };
}

/* ------------------------------ 开票 / 应承担税金（F-227 / D5） ------------------------------ */
function partyShort(book, party, tpl, R) {
  const m = (tpl.partyShortByBook || {})[book];
  if (m) return m;
  const ps = needObj(R, 'voucherRender.partyShort', W);
  return party ? str(party).replace(re(ps.suffixPattern), '').slice(0, ps.maxLen) : '';
}
function groupLines(tpl, group) {
  const g = need(tpl, `groups.${group}.lines`, 'invoice.json');
  const by = {};
  for (const l of g) by[l.amountFrom] = l;
  return by;
}

function renderInvoice(docs, p, R) {
  const tpl = p.tpl || {};
  const S = needObj(R, 'voucherRender.summary', W);
  const group = p.group || 'invoice';
  const book = docs[0].book;
  const party = (tpl.counterpartyByBook || {})[book] || docs[0].invoiceParty || null;
  const short = partyShort(book, party, tpl, R);
  const goodsDefault = need(tpl, 'defaultGoods', 'invoice.json');
  const lines = []; const blockers = [];
  if (!party) blockers.push({ code: 'counterparty_missing', message: '单据取不到合同对方（甲方），也没有按账簿配（invoice.json#counterpartyByBook）' });
  const mk = (l, amount, summary, oaId, aux) => ({ side: l.side, kind: group, subjectCode: str(l.subjectCode), subjectName: l.name || '', resolvedBy: 'template', summary, amountCents: amount, oaId, invoiceIds: [], aux, cf: null });

  if (group === 'tax') {
    const G = groupLines(tpl, 'tax');
    let sumAll = 0; let totalAll = 0;
    for (const d of docs) {
      const vat = cents(d.vatBurdenCents, '本次应承担增值税');
      const sur = cents(d.surtaxCents, '应承担的附加税费');
      const parts = { surtax_city: cents(d.surtaxCityCents), surtax_edu: cents(d.surtaxEduCents), surtax_local_edu: cents(d.surtaxLocalEduCents) };
      if (vat == null || sur == null) { blockers.push({ code: 'tax_field_missing', oaId: d.oaId, message: `单据 ${d.docNo} 缺「本次应承担增值税 / 应承担的附加税费」字段` }); continue; }
      if (Object.values(parts).some(v => v == null)) {
        blockers.push({ code: 'surtax_split_missing', oaId: d.oaId, message: `单据 ${d.docNo} 附加税只有合计 ${yuan2(sur)}，缺城建/教育/地方教育三项源明细（D5：不按比例拆）` });
        continue;
      }
      const ps = parts.surtax_city + parts.surtax_edu + parts.surtax_local_edu;
      if (ps !== sur) { blockers.push({ code: 'surtax_split_mismatch', oaId: d.oaId, message: `单据 ${d.docNo} 附加税三项之和 ${yuan2(ps)} ≠ 合计 ${yuan2(sur)}，转人工` }); continue; }
      const amt = yuanText(d.amountCents);
      lines.push(mk(G.oa_vat_burden, vat, fmt(S.taxVat, { amount: amt, short }), d.oaId, {}));
      for (const k of ['surtax_city', 'surtax_edu', 'surtax_local_edu']) lines.push(mk(need(G, k, 'invoice.json#groups.tax'), parts[k], fmt(S.taxSurtax, { amount: amt, short }), d.oaId, {}));
      lines.push(mk(G.vat_burden_plus_surtax, vat + sur, fmt(S.taxCredit, { amount: amt, short }), d.oaId, { counterparty: VR(R, 'internalCounterparty') }));
      sumAll += vat + sur; totalAll += cents(d.amountCents) || 0;
    }
    if (blockers.length) return fail(blockers);
    return { ok: true, lines, warnings: [], summary: fmt(S.taxVat, { amount: yuanText(totalAll), short }),
      totals: { debit: sumAll, credit: sumAll, ded: 0, oa: sumAll, offset: 0, reserve: 0 }, stats: { invoiceCount: 0, docCount: docs.length, kind: 'tax' } };
  }

  const G = groupLines(tpl, 'invoice');
  let ticketCount = 0; let netAll = 0; let totalAll = 0;
  for (const d of docs) {
    let tickets = Array.isArray(d.tickets) ? d.tickets.filter(t => t && (t.totalCents || t.netCents)) : [];
    if (!tickets.length) {
      const totalC = cents(d.amountCents, '申请开票金额');
      const taxC = cents(d.taxAmountCents, '税额');
      const netC = cents(d.amountNetCents, '不含税金额');
      if (totalC == null || taxC == null || netC == null) {
        blockers.push({ code: 'invoice_tax_missing', oaId: d.oaId, message: `单据 ${d.docNo} 没有销项票明细，表单也缺税额/不含税金额（F-227/D5：不按税率倒算）` });
        continue;
      }
      tickets = [{ totalCents: totalC, netCents: netC, taxCents: taxC, goods: goodsDefault }];
    }
    for (const t of tickets) {
      const tt = cents(t.totalCents); const tn = cents(t.netCents); const tx = cents(t.taxCents);
      if (tt == null || tn == null || tx == null || tn + tx !== tt) {
        blockers.push({ code: 'ticket_not_closed', oaId: d.oaId, message: `单据 ${d.docNo} 票面价税合计 ≠ 不含税 + 税额，转人工` });
        continue;
      }
      ticketCount++; netAll += tn; totalAll += tt;
      const summary = fmt(S.invoiceTicket, { goods: str(t.goods || goodsDefault), amount: yuanText(tt), short });
      lines.push(mk(G.ticket_total, tt, summary, d.oaId, { counterparty: party }));
      lines.push(mk(G.ticket_net, tn, summary, d.oaId, { counterparty: party }));
      lines.push(mk(G.ticket_tax, tx, summary, d.oaId, {}));
    }
  }
  if (blockers.length) return fail(blockers);
  const carry = fmt(S.invoiceCarry, { amount: yuanText(netAll), short });
  for (const l of g2(tpl)) lines.push(mk(l, netAll, carry, docs[0].oaId, {}));
  return { ok: true, lines, warnings: [], summary: fmt(S.invoiceHead, { goods: goodsDefault, amount: yuanText(totalAll), short }),
    totals: { debit: total(lines, 'debit'), credit: total(lines, 'credit'), ded: 0, oa: totalAll, offset: 0, reserve: 0 },
    stats: { invoiceCount: ticketCount, docCount: docs.length, kind: 'invoice' } };
}
function g2(tpl) { return need(tpl, 'groups.invoice.lines', 'invoice.json').filter(l => l.amountFrom === 'sum_ticket_net'); }

/* ------------------------------ 附单据数（F-006） ------------------------------ */
function attachmentOf(kind, stats, R) {
  const rule = needObj(R, 'voucherRender.attachment', W)[kind];
  if (rule === undefined) throw new K.RuleConfigError(`voucher-render.json#attachment 未配置 ${kind}`);
  if (Number.isInteger(rule)) return rule;
  if (rule === 'invoices+docs') return stats.invoiceCount + stats.docCount;
  if (rule === 'tickets+1') return stats.invoiceCount + 1;
  throw new K.RuleConfigError(`voucher-render.json#attachment.${kind} 口径无法识别：${rule}`);
}

function buildHeader(docs, rendered, p, R) {
  const dates = docs.map(d => str(d.businessDate).slice(0, 10)).filter(Boolean).sort();
  const bizDate = dates.length ? dates[dates.length - 1] : null;
  const voucherDate = rendered.voucherDate || p.today;
  if (!voucherDate) throw new K.RuleInputError('制单日期缺失：调用方必须传 today（规则层不取系统时间）');
  const mp = monthOf(voucherDate, R);
  const kind = p.mode === 'invoice' ? (p.group === 'tax' ? 'tax' : 'invoice') : p.mode;
  // 2026-12-08（用户拍板）：表头摘要口径外置到 voucher-render.json#summaryHeader。
  //   默认 first_line = 取首行分录摘要 —— 草稿标题 / NCC 表头 / 首行分录三处文案完全一致；
  //   不再生成「付X报销Y等N笔」（NCC 凭证维护按表头摘要显示，带笔数对不上业务；笔数由附单据数体现）。
  //   invoice / tax 仍取 total：表头金额是整张凭证的合计，首行只是其中一张票。
  const HM = needObj(R, 'voucherRender.summaryHeader', W);
  const headerMode = HM[kind] || HM.default;
  const firstLine = (rendered.lines || []).find(l => str(l.summary));
  const firstText = firstLine ? str(firstLine.summary) : '';
  const summary = headerMode === 'total'
    ? (str(rendered.summary) || firstText || docs[0].docNo)
    : (firstText || str(rendered.summary) || docs[0].docNo);
  return { summary, voucherDate, bizDate, attachment: attachmentOf(kind, rendered.stats, R), fiscalYear: mp ? mp.year : null, period: mp ? mp.period : null };
}

/** 统一入口 */
function render(p, R) {
  const docs = (p.docs || []).filter(Boolean);
  if (!docs.length) return fail([{ code: 'no_doc', message: '没有可生成的单据' }]);
  const fn = { settle: renderSettle, fund: renderFund, loan: renderLoan, receipt: renderReceipt, transfer_oa: renderTransfer, invoice: renderInvoice, expense: renderExpense }[p.mode];
  if (!fn) return fail([{ code: 'mode_unknown', message: `未知渲染模式 ${p.mode}` }]);
  const r = fn(docs, { ...p }, R);
  if (!r.ok) return r;
  const header = buildHeader(docs, r, { ...p, variantKey: (p.variant || {}).key }, R);
  const missingDate = docs.filter(d => !d.businessDate);
  if (missingDate.length) r.warnings.push({ code: 'date_missing', message: `${missingDate.length} 张单据没有业务日期，制单日期按 ${header.voucherDate}` });
  const bizPeriods = K.uniq(docs.map(d => (monthOf(d.businessDate, R) || {}).period));
  if (header.period && bizPeriods.length && !bizPeriods.includes(header.period)) {
    r.warnings.push({ code: 'period_by_today', message: `单据业务日期在 ${bizPeriods.join(' / ')}，制单日期 ${header.voucherDate} 落在 ${header.period}` });
  }
  for (const l of r.lines) if (!l.summary) l.summary = header.summary;
  if (!header.period) return fail([{ code: 'period_missing', message: '算不出会计期间' }], r.warnings);
  const debit = total(r.lines, 'debit'); const credit = total(r.lines, 'credit');
  if (debit !== credit) return { ok: false, blockers: [{ code: 'not_balanced', message: `借贷不平衡：借 ${yuan2(debit)} / 贷 ${yuan2(credit)}（零容差）` }], warnings: r.warnings, lines: r.lines };
  return { ok: true, header, lines: r.lines, warnings: r.warnings, totals: { ...r.totals, debit, credit }, stats: r.stats, version: VERSION };
}

module.exports = {
  VERSION, render, renderExpense, renderSettle, renderFund, renderLoan, renderReceipt, renderTransfer, renderInvoice,
  allocateByWeight, expenseWord, settleCategory, expenseSubject, chooseDebitOf, isUnmatched, variantFromChoice,
  buildHeader, attachmentOf, monthOf, guessLoanPurpose, cleanPurpose, wanText, transferSummaryOf,
};
