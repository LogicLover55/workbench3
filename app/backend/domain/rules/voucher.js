'use strict';
/**
 * 凭证规则（3.0，纯函数）——对应 2.1 rules/voucher.js
 *   - 9+1 项生成前置检查（任一不过即阻断）
 *   - 模板变体选择（when 内条件 AND，数组内 OR）
 *   - 零星科目解析（费用明细 → 事由关键词 → 「其他」）
 *   - 模板行金额试算 computeLines、绑定校验 validateBind
 * 与 2.1 的差异：借贷平衡/绑定金额严格相等（零容差）；抵扣额口径走 deduction.js（D2）。
 */
const { need, needArr, re, str, cents, yuan2 } = require('./_kit');
const { deductionOf } = require('./deduction');

const VERSION = 'voucher-v3.0';
const W = 'voucher-check.json';

function stripTitleMarks(title, R) {
  return str(title).replace(re(need(R, 'voucherCheck.titleStateMarkPattern', W)), '').trim();
}

/** when 里声明的每一个条件都成立才算命中；一个条件都没声明视为不命中 */
function matchesWhen(w, doc, R) {
  if (!w) return false;
  const title = str(doc.title);
  const head = stripTitleMarks(title, R);
  const docNo = str(doc.docNo);
  const amount = doc.amountCents == null ? null : cents(doc.amountCents, '单据金额');
  const reason = str(doc.reason);
  const usage = str(doc.usage);
  const costItems = Array.isArray(doc.costItems) ? doc.costItems.map(String) : [];
  let declared = 0;
  const arr = k => Array.isArray(w[k]) && w[k].length;
  if (arr('all')) { declared++; if (!w.all.every(k => k && title.includes(k))) return false; }
  if (arr('titlePrefix')) { declared++; if (!w.titlePrefix.some(p => p && head.startsWith(p))) return false; }
  if (arr('docNoPrefix')) { declared++; if (!w.docNoPrefix.some(p => p && docNo.startsWith(p))) return false; }
  if (arr('keywords')) { declared++; if (!w.keywords.some(k => k && title.includes(k))) return false; }
  if (arr('costItem')) { declared++; if (!w.costItem.some(k => costItems.includes(k))) return false; }
  if (arr('reasonKeywords')) { declared++; if (!w.reasonKeywords.some(k => k && reason.includes(k))) return false; }
  if (arr('usage')) { declared++; if (!w.usage.some(k => k && usage.includes(k))) return false; }
  if (w.amountLtCents != null) { declared++; if (!(amount != null && amount < cents(w.amountLtCents))) return false; }
  if (w.amountGteCents != null) { declared++; if (!(amount != null && amount >= cents(w.amountGteCents))) return false; }
  return declared > 0;
}

function pickVariant(tpl, doc, R) {
  if (!tpl) return null;
  for (const v of (tpl.variants || [])) if (matchesWhen(v.when, doc || {}, R)) return v;
  if (!Array.isArray(tpl.variants) || !tpl.variants.length) return Array.isArray(tpl.lines) && tpl.lines.length ? tpl : null;
  return tpl.default || null;
}

/** 零星单借方科目：填报人选的费用明细（「其他」除外）→ 事由关键词 → 兜底「其他」（costMap=oa-field-map.json#costItems） */
function resolveCostSubject(ctx, R) {
  const raw = ctx.costMap;
  if (!raw || !raw.map) throw new Error('零星科目解析缺 costMap（oa-field-map.json#costItems）');
  const other = need(R, 'voucherCheck.costItemOther', W);
  const fallback = need(R, 'voucherCheck.costItemFallback', W);
  for (const rawName of (ctx.costItems || [])) {
    const name = String(rawName == null ? '' : rawName).trim();   // 2026-12-15：OA 下拉历史值带前后空格（' 办公费 '），不 trim 会落兜底「其他」
    if (!name || name === other) continue;
    if (raw.map[name]) return { ...raw.map[name], resolvedBy: `cost_item:${name}` };
  }
  const reason = str(ctx.reason);
  if (reason) {
    for (const [name, list] of Object.entries(raw.reasonKeywords || {})) {
      if (name.startsWith('_') || !Array.isArray(list)) continue;
      if (list.some(k => k && reason.includes(k)) && raw.map[name]) return { ...raw.map[name], resolvedBy: `reason:${name}` };
    }
  }
  if (raw.map[fallback]) return { ...raw.map[fallback], resolvedBy: 'fallback' };
  return null;
}

/** 模板行金额试算（抵扣额走 D2 口径；缺抵扣额拒绝出数，绝不按 0） */
function computeLines(lines, ctx, R) {
  const invoices = ctx.invoices || [];
  const fail = reason => ({ ok: false, reason, lines: [], debitTotal: 0, creditTotal: 0, balanced: false, dropped: [] });
  const ded = invoices.map(i => deductionOf(i, R));
  const missingDed = ded.filter(d => d.state !== 'ok').length;
  const s = fn => invoices.reduce((n, i, k) => n + (cents(fn(i, k)) || 0), 0);
  const totals = {
    total: s(i => i.totalCents), tax: s(i => i.taxCents), amount: s(i => i.amountCents),
    ded: missingDed ? null : s((i, k) => ded[k].cents),
    oa: ctx.oaAmountCents == null ? null : cents(ctx.oaAmountCents, 'OA 金额'),
  };
  const fromCostItem = need(R, 'voucherCheck.subjectFromCostItem', W);
  const out = []; const dropped = [];
  for (const l of lines || []) {
    const src = str(l.amountFrom);
    let subjectCode = l.subjectCode; let subjectName = l.subjectName; let resolvedBy = null;
    if (l.subjectFrom) {
      if (l.subjectFrom !== fromCostItem) return fail(`unknown_subject_source:${l.subjectFrom}`);
      const r = resolveCostSubject(ctx, R);
      if (!r) return fail(`subject_unresolved:${fromCostItem}`);
      ({ subjectCode, subjectName, resolvedBy } = r);
    }
    const needsDed = ['cost_net', 'vat_deductible', 'deductible'].includes(src);
    if (needsDed && missingDed) return { ...fail('deduction_missing'), missingDed };
    const table = {
      cost_net: () => totals.total - totals.ded, vat_deductible: () => totals.ded, deductible: () => totals.ded,
      invoice_total: () => totals.total, invoice_net: () => totals.total - totals.tax, invoice_tax: () => totals.tax,
      invoice_amount: () => totals.amount, oa_amount: () => totals.oa,
      fixed: () => (l.fixedCents == null ? null : cents(l.fixedCents)),
    };
    if (!table[src]) return fail(`unknown_amount_source:${src || '(空)'}`);
    const amount = table[src]();
    if (amount == null) return fail(`amount_source_empty:${src}`);
    if (l.skipIfZero && amount === 0) { dropped.push({ ...l, amountCents: 0, reason: 'zero' }); continue; }
    out.push({ ...l, subjectCode, subjectName, resolvedBy, amountCents: amount,
      debitCents: l.side === 'debit' ? amount : 0, creditCents: l.side === 'credit' ? amount : 0 });
  }
  const debitTotal = out.reduce((n, l) => n + l.debitCents, 0);
  const creditTotal = out.reduce((n, l) => n + l.creditCents, 0);
  return { ok: true, lines: out, dropped, debitTotal, creditTotal, balanced: debitTotal === creditTotal, totals };
}

/** 检查项序号取自 voucher-check.json#checks（代码不写序号） */
function checkNo(code, R) {
  const c = needArr(R, 'voucherCheck.checks', W).find(x => x.code === code);
  if (!c) throw new Error(`voucher-check.json#checks 未登记 ${code}`);
  return c.no;
}

/** 生成前置检查 */
function check(ctx, R) {
  const blockers = []; const checks = [];
  const oa = ctx.oa || {};
  const invoices = ctx.invoices || [];
  const block = (no, code, message, objectType = 'oa', objectId = null) =>
    blockers.push({ no, code, message, objectType, objectId: objectId == null ? String(oa.id) : String(objectId) });
  const collected = needArr(R, 'voucherCheck.collectedStates', W);
  const N = code => checkNo(code, R);
  const skipInv = oa.need === false && oa.needVoucher === true;

  if (!skipInv && !invoices.length) block(N('relation_missing'), 'relation_missing', '单据没有已确认的发票关系');
  checks.push({ no: N('relation_missing'), code: 'relation_missing', pass: skipInv || invoices.length > 0, skipped: skipInv,
    detail: skipInv ? '免票流程（付款/借款），不参与发票关系检查' : `${invoices.length} 张` });

  const notCollected = skipInv ? [] : invoices.filter(i => !collected.includes(str(i.collectionStatus)));
  for (const i of notCollected) block(N('invoice_not_collected'), 'invoice_not_collected', `发票 ${i.invoiceNo} 未采集到易税（${i.collectionStatus || '未知'}）`, 'invoice', i.id);
  checks.push({ no: N('invoice_not_collected'), code: 'invoice_not_collected', pass: notCollected.length === 0, skipped: skipInv, detail: `${notCollected.length} 张未采集` });

  const badDed = skipInv ? [] : invoices.map(i => [i, deductionOf(i, R)]).filter(([, d]) => d.state !== 'ok');
  for (const [i, d] of badDed) block(N('deduction_unconfirmed'), 'deduction_unconfirmed', `发票 ${i.invoiceNo}：${d.reason}（不按 0 记账）`, 'invoice', i.id);
  checks.push({ no: N('deduction_unconfirmed'), code: 'deduction_unconfirmed', pass: badDed.length === 0, skipped: skipInv, detail: `${badDed.length} 张缺抵扣额/口径冲突` });

  const tpl = ctx.template;
  const variant = ctx.templateVariant || null;
  const tplLines = (variant && Array.isArray(variant.lines) && variant.lines.length) ? variant.lines
    : ((!tpl || !Array.isArray(tpl.variants) || !tpl.variants.length) && tpl && Array.isArray(tpl.lines) ? tpl.lines : []);
  if (!tpl) block(N('template_missing'), 'template_missing', `流程类型 ${oa.processType || '未知'} 未配置凭证模板`);
  else if (!tplLines.length) block(N('template_missing'), 'template_unmatched', `模板 ${tpl.template || '-'} 未能按标题归类，需人工指定变体`);
  checks.push({ no: N('template_missing'), code: 'template_missing', pass: !!tplLines.length, detail: tpl ? `${tpl.template || '-'} / ${tplLines.length} 行` : '无模板' });

  const subs = ctx.bookSubjects;
  if (tplLines.length && subs && subs.size) {
    const missing = [...new Set(tplLines.map(l => str(l.subjectCode)).filter(c => c && !subs.has(c)))];
    if (missing.length) block(N('subject_not_in_book'), 'subject_not_in_book', `账簿 ${oa.book || '?'} 无科目：${missing.slice(0, 5).join(', ')}`);
    checks.push({ no: N('subject_not_in_book'), code: 'subject_not_in_book', pass: missing.length === 0, detail: missing.length ? `${missing.length} 个缺科目` : '全部存在' });
  } else {
    checks.push({ no: N('subject_not_in_book'), code: 'subject_not_in_book', pass: false, skipped: true, detail: '未取到账簿科目表或模板未配置' });
  }

  const rendered = tplLines.some(l => l.debitCents != null || l.creditCents != null);
  const calc = tplLines.length && !rendered ? computeLines(tplLines, {
    oaAmountCents: oa.amountCents, invoices, costItems: oa.costItems, reason: oa.reason, costMap: ctx.costMap,
  }, R) : null;
  const linesForCheck = rendered ? tplLines : (calc && calc.ok ? calc.lines : null);
  if (linesForCheck) {
    const debit = linesForCheck.reduce((n, l) => n + (cents(l.debitCents) || 0), 0);
    const credit = linesForCheck.reduce((n, l) => n + (cents(l.creditCents) || 0), 0);
    if (debit !== credit) block(N('not_balanced'), 'not_balanced', `借贷不平衡：借 ${yuan2(debit)} / 贷 ${yuan2(credit)}（零容差）`);
    checks.push({ no: N('not_balanced'), code: 'not_balanced', pass: debit === credit, detail: `借 ${yuan2(debit)} / 贷 ${yuan2(credit)}` });
  } else {
    checks.push({ no: N('not_balanced'), code: 'not_balanced', pass: false, skipped: true,
      detail: !tplLines.length ? '模板未配置，无法计算' : `金额无法计算：${calc ? calc.reason : '未知'}` });
  }

  if (tplLines.length) {
    const ph = re(need(R, 'voucherCheck.placeholderPattern', W));
    const missingAux = []; const pending = [];
    for (const l of tplLines) for (const a of (l.requireAux || [])) {
      const v = (l.aux || {})[a];
      if (v == null || v === '') missingAux.push(`${l.subjectCode || '?'}:${a}`);
      else if (ph.test(String(v))) pending.push(`${l.subjectCode || '?'}:${a}=${v}`);
    }
    if (missingAux.length) block(N('aux_missing'), 'aux_missing', `辅助核算缺值：${missingAux.slice(0, 5).join(', ')}`);
    checks.push(missingAux.length ? { no: N('aux_missing'), code: 'aux_missing', pass: false, detail: `${missingAux.length} 项缺值` }
      : pending.length ? { no: N('aux_missing'), code: 'aux_missing', pass: false, skipped: true, detail: `${pending.length} 项待解析占位符` }
        : { no: N('aux_missing'), code: 'aux_missing', pass: true, detail: '辅助值均已确定' });
  } else {
    checks.push({ no: N('aux_missing'), code: 'aux_missing', pass: false, skipped: true, detail: '模板未配置，无法计算' });
  }

  const open = ctx.openDrafts || [];
  if (open.length) block(N('draft_duplicate'), 'draft_duplicate', `已有未结束草稿 ${open.map(d => d.draft_no || d.draftNo).join(', ')}`);
  checks.push({ no: N('draft_duplicate'), code: 'draft_duplicate', pass: open.length === 0, detail: `${open.length} 张` });

  const occupied = ctx.occupiedInvoiceIds || new Set();
  const busy = invoices.filter(i => occupied.has(Number(i.id)));
  for (const i of busy) block(N('invoice_occupied'), 'invoice_occupied', `发票 ${i.invoiceNo} 已被其他草稿占用`, 'invoice', i.id);
  checks.push({ no: N('invoice_occupied'), code: 'invoice_occupied', pass: busy.length === 0, detail: `${busy.length} 张被占用` });

  const per = ctx.period;
  const periodOk = !!(per && per.book && per.fiscalYear && per.period);
  if (!periodOk) block(N('period_missing'), 'period_missing', '账簿或会计期间未确定');
  checks.push({ no: N('period_missing'), code: 'period_missing', pass: periodOk, detail: per ? `${per.book}/${per.period}` : '未确定' });

  checks.sort((a, b) => a.no - b.no);
  return { ok: blockers.length === 0, blockers, checks, version: VERSION };
}

/** 绑定校验：草稿借方与 NCC 凭证借方严格相等 */
function validateBind({ draft, voucher, bindsOnPk = [] }, R) {
  const blockers = [];
  const ok = needArr(R, 'voucherCheck.bindableDraftStatuses', W);
  if (!draft) blockers.push({ code: 'draft_not_found', message: '草稿不存在' });
  else if (!ok.includes(draft.status)) blockers.push({ code: 'draft_status_invalid', message: `草稿状态为「${draft.status}」，不允许绑定` });
  if (!voucher) blockers.push({ code: 'voucher_not_found', message: '该 PK 在本地凭证库不存在' });
  const other = bindsOnPk.filter(b => !draft || b.draft_id !== draft.id);
  if (other.length) blockers.push({ code: 'pk_used_by_other', message: `这个 NCC 凭证已被草稿 ${other.map(b => b.draft_id).join('、')} 绑定` });
  if (draft && voucher) {
    const dd = cents(draft.total_debit_cents) || 0;
    const vd = cents(voucher.debit_cents) || 0;
    if (dd !== vd) blockers.push({ code: 'amount_mismatch', message: `草稿借方 ${yuan2(dd)} ≠ 凭证借方 ${yuan2(vd)}（零容差）` });
  }
  return { ok: blockers.length === 0, blockers };
}

function checkMeta(R) { return needArr(R, 'voucherCheck.checks', W); }
function collectedStates(R) { return needArr(R, 'voucherCheck.collectedStates', W); }

/**
 * 应付账款末级方向口径（voucher-check.json#leafSideRule，2026-12-30）
 *   借方只能记 ..02 付款额、贷方只能记 ..01 结算额；反向即串科目。
 *   退款/红字冲回放行：摘要命中 exceptionSummaryKeywords，或金额为负的红字行。
 * 返回 [{ index, lineNo, side, code, expected, expectName, actual, actualName }]
 */
function leafSideIssues(lines, R) {
  const cfg = (R && R.voucherCheck && R.voucherCheck.leafSideRule) || null;
  if (!cfg) return [];
  const prefixes = cfg.codePrefixes || [];
  const exempt = cfg.exceptionSummaryKeywords || [];
  const out = [];
  (lines || []).forEach((l, i) => {
    const code = str(l && l.subjectCode);
    if (!code || !prefixes.some(p => p && code.startsWith(p))) return;
    const side = l.side;
    const expectSuffix = side === 'debit' ? cfg.debitSuffix : (side === 'credit' ? cfg.creditSuffix : null);
    const wrongSuffix = side === 'debit' ? cfg.creditSuffix : (side === 'credit' ? cfg.debitSuffix : null);
    if (!expectSuffix || !wrongSuffix || expectSuffix === wrongSuffix) return;
    if (!code.endsWith(wrongSuffix) || code.endsWith(expectSuffix)) return;
    if (Number(l.amountCents) < 0) return;                      // 红字行
    if (exempt.some(k => k && str(l.summary).includes(k))) return; // 退款/冲回
    out.push({
      index: i, lineNo: l.no || (i + 1), side, code,
      expected: expectSuffix, expectName: side === 'debit' ? cfg.debitName : cfg.creditName,
      actual: wrongSuffix, actualName: side === 'debit' ? cfg.creditName : cfg.debitName,
    });
  });
  return out;
}

module.exports = { VERSION, check, validateBind, pickVariant, matchesWhen, computeLines, resolveCostSubject, stripTitleMarks, checkMeta, collectedStates, leafSideIssues };
