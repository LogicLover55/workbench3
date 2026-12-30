'use strict';
/**
 * 单项目驾驶舱 · 指标目录（2026-12-20 阶段 4）
 *
 * 7 个指标（§4.5）：contract.total / invoice.total / cost.total / ar.balance / ap.balance / funds.total / plan.exec
 * 累计口径：自首个有数据期间至 asOf（默认最近有数据的期间）。
 * 数据来源：
 *   合同额 / 分税率合同额 / 目标成本 ← v3_project_profile（项目维护）
 *   开票 ← yishui_sales_line（按 tax_rate 分组；book 为空的行按 pro_name 归属）
 *   成本 / 费用 / 税金及附加 / 收款 / 付款 / 应收 / 应付 / 资金头寸 ← ncc_balance 末级科目（含未记账口径）
 *   资金计划 ← v3_entrust_plan_row（结算/已付/欠付只取原始计划行 is_adjust=0；已批含调整申请行 is_adjust=1）
 * 纯函数（传 db）便于单测；只读、不写库。
 */
const num = v => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const isCode = c => /^\d+$/.test(String(c || ''));
const { balances, leavesOf } = require('../../../domain/rules/dashboard');

function normRateBp(rate) {
  const r = Number(rate);
  if (!Number.isFinite(r)) return 0;
  return r > 1 ? Math.round(r * 100) : Math.round(r * 10000);
}
function rateLabel(bp) {
  if (bp === 1300) return '设备 13%';
  if (bp === 900) return '建安 9%';
  if (bp === 600) return '其他 6%';
  if (bp === 300) return '其他 3%';
  return `税率 ${(bp / 100).toFixed(0)}%`;
}

function bookCfg(cfg, book) {
  return ((cfg && cfg.books && cfg.books.books) || []).find(b => b.key === book) || null;
}

/** 易税销项行归属：book 列有值直接用；为空按 pro_name 匹配账套的易税项目名 */
function salesBelongsTo(row, book, bcfg) {
  if (row.book) return row.book === book;
  const want = bcfg && bcfg.yishui && bcfg.yishui.proName;
  if (!want) return false;
  const n = String(row.pro_name || ''), w = String(want);
  if (!n) return false;
  if (n === w) return true;
  const core = w.replace(/^【[^】]*】/, '').trim();
  return !!core && n.includes(core.slice(0, 10));
}

function loadBalance(db, book, from, to) {
  try {
    return db.prepare('SELECT subject_code, subject_name, period, debit_cents, credit_cents FROM ncc_balance WHERE book=? AND period>=? AND period<=?').all(book, from, to).filter(r => isCode(r.subject_code));
  } catch (e) { return []; }
}

function loadSales(db, book, from, to, cfg) {
  let rows = [];
  try { rows = db.prepare('SELECT book, pro_name, no_tax_cents, tax_cents, amount_tax_cents, tax_rate, period, purchaser, contract FROM yishui_sales_line WHERE period>=? AND period<=?').all(from, to); } catch (e) { rows = []; }
  const bcfg = bookCfg(cfg, book);
  return rows.filter(r => salesBelongsTo(r, book, bcfg));
}

function loadProfile(db, book) {
  try {
    const row = db.prepare('SELECT * FROM v3_project_profile WHERE book=?').get(book);
    if (!row) return null;
    return require('../../../domain/rules/projectProfile').fromRow(row);
  } catch (e) { return null; }
}

function rangeOf(db, book, asOf) {
  let periods = [];
  try { periods = db.prepare('SELECT DISTINCT period FROM ncc_balance WHERE book=? ORDER BY period').all(book).map(r => r.period); } catch (e) { periods = []; }
  if (!periods.length) {
    try { periods = db.prepare('SELECT DISTINCT period FROM v3_ncc_seq_sync WHERE book=? ORDER BY period').all(book).map(r => r.period); } catch (e) { periods = []; }
  }
  const from = periods[0] || null;
  const latest = periods.length ? periods[periods.length - 1] : null;
  const to = asOf && /^\d{4}-\d{2}$/.test(String(asOf)) ? String(asOf) : latest;
  return { from, to, periods: periods.filter(p => !to || p <= to) };
}

/** 汇总一个账套的驾驶舱数据（纯读） */
function projectSnapshot(db, cfg, { book, asOf } = {}) {
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  const range = rangeOf(db, book, asOf);
  const from = range.from, to = range.to;
  const profile = loadProfile(db, book);
  let derived = null;
  if (profile) { try { derived = require('../../../domain/rules/projectProfile').computeProfile(profile).derived; } catch (e) { derived = null; } }

  const bal = from && to ? loadBalance(db, book, from, to) : [];
  const accounts = balances(bal, cfg.rules);
  const costCents = accounts.cost.totalCents;
  const expenseCents = accounts.expense.totalCents;
  const taxSurchargeCents = accounts.taxSurcharge.totalCents;
  const costTotalCents = costCents + expenseCents + taxSurchargeCents;
  const receivedCents = accounts.received.totalCents;
  const paidCents = accounts.paid.totalCents;
  const fundsCents = accounts.funds.totalCents;
  const arBalanceCents = accounts.arBalance.totalCents;
  const apBalanceCents = accounts.apBalance.totalCents;
  const taxPayableCents = accounts.taxPayable.totalCents;

  const sales = from && to ? loadSales(db, book, from, to, cfg) : [];
  let invTotal = 0, invNoTax = 0, invTax = 0; const byRate = new Map();
  for (const r of sales) {
    const incl = num(r.amount_tax_cents), noTax = num(r.no_tax_cents), tax = num(r.tax_cents), bp = normRateBp(r.tax_rate);
    invTotal += incl; invNoTax += noTax; invTax += tax;
    const g = byRate.get(bp) || { rateBp: bp, label: rateLabel(bp), inclCents: 0, noTaxCents: 0, taxCents: 0, rows: 0 };
    g.inclCents += incl; g.noTaxCents += noTax; g.taxCents += tax; g.rows += 1;
    byRate.set(bp, g);
  }

  const contractIncl = profile ? num(profile.contractInclCents) : 0;
  const contractByRate = profile ? [
    { key: 'equip', label: '设备 13%', rateBp: num(profile.equipRateBp), inclCents: derived ? derived.equipInclCents : 0, exclCents: num(profile.equipExclCents), taxCents: num(profile.equipTaxCents) },
    { key: 'build', label: '建安 9%', rateBp: num(profile.buildRateBp), inclCents: derived ? derived.buildInclCents : 0, exclCents: num(profile.buildExclCents), taxCents: num(profile.buildTaxCents) },
    { key: 'other', label: '其他 6%', rateBp: num(profile.otherRateBp), inclCents: derived ? derived.otherInclCents : 0, exclCents: num(profile.otherExclCents), taxCents: num(profile.otherTaxCents) },
  ] : [];

  // 分税率进度：合同分项（设备/建安/其他）对上开票税率（13/9/6，3% 并入其他）
  const rateProgress = profile ? contractByRate.map(c => {
    const inv = byRate.get(c.rateBp) || { inclCents: 0 };
    const extra = (c.key === 'other') ? (byRate.get(300) ? byRate.get(300).inclCents : 0) : 0;
    const invoiced = inv.inclCents + extra;
    return { key: c.key, label: c.label, contractCents: c.inclCents, invoicedCents: invoiced, pctBp: c.inclCents ? Math.round(invoiced * 10000 / c.inclCents) : 0 };
  }) : [];

  // 资金计划（v3_entrust_plan_row）
  // 2026-12-21 调整申请接入：结算 / 已付 / 欠付只汇总原始计划行（is_adjust=0）——调整行的累计结算/累计付款/欠款额
  // 重复填列客商累计数（同一客商同月可能既在计划单又在调整单），相加会翻倍；已批含调整行（调整就是追加批准额度）。
  let plan = { settleCents: 0, paidCents: 0, debtCents: 0, approvedCents: 0, adjustApprovedCents: 0, rows: 0, adjustRows: 0 };
  try {
    const p = db.prepare(`SELECT
        IFNULL(SUM(CASE WHEN is_adjust=0 THEN 1 ELSE 0 END),0) n,
        IFNULL(SUM(CASE WHEN is_adjust=0 THEN settle_cents END),0) s,
        IFNULL(SUM(CASE WHEN is_adjust=0 THEN paid_cents END),0) p,
        IFNULL(SUM(CASE WHEN is_adjust=0 THEN debt_cents END),0) d,
        IFNULL(SUM(approved_cents),0) a,
        IFNULL(SUM(CASE WHEN is_adjust=1 THEN approved_cents END),0) aa,
        IFNULL(SUM(CASE WHEN is_adjust=1 THEN 1 ELSE 0 END),0) ar
      FROM v3_entrust_plan_row WHERE book=?`).get(book);
    plan = {
      settleCents: num(p && p.s), paidCents: num(p && p.p), debtCents: num(p && p.d),
      approvedCents: num(p && p.a), adjustApprovedCents: num(p && p.aa),
      rows: num(p && p.n), adjustRows: num(p && p.ar),
    };
  } catch (e) { /* 表不存在则保持 0 */ }

  const gapCents = costTotalCents - receivedCents;
  const targetCostCents = profile && profile.targetCostCents != null && profile.targetCostCents !== '' ? num(profile.targetCostCents) : null;
  const costVsTargetBp = (targetCostCents && targetCostCents > 0) ? Math.round(costTotalCents * 10000 / targetCostCents) : null;
  const receivedRateBp = invTotal ? Math.round(receivedCents * 10000 / invTotal) : 0;

  const metrics = [
    { key: 'contract.total', label: '合同总金额（含税）', valueCents: contractIncl, caliberId: 'K-74' },
    { key: 'invoice.total', label: '累计开票（= 累计结算）', valueCents: invTotal, caliberId: 'K-66' },
    { key: 'cost.total', label: '累计成本 + 费用 + 税金及附加', valueCents: costTotalCents, caliberId: 'K-71' },
    { key: 'ar.balance', label: '应收账款余额', valueCents: arBalanceCents, caliberId: 'K-76' },
    { key: 'ap.balance', label: '应付账款余额', valueCents: apBalanceCents, caliberId: 'K-77' },
    { key: 'funds.total', label: '资金头寸', valueCents: fundsCents, caliberId: 'K-78' },
    { key: 'plan.exec', label: '资金计划结算额', valueCents: plan.settleCents, caliberId: 'K-79' },
  ];

  const data = {
    book, from, to, months: range.periods,
    contract: { inclCents: contractIncl, exclCents: derived ? derived.contractExclCents : 0, taxCents: derived ? derived.contractTaxCents : 0, byRate: contractByRate, rateProgress },
    invoice: { totalCents: invTotal, noTaxCents: invNoTax, taxCents: invTax, byRate: [...byRate.values()].sort((a, b) => b.rateBp - a.rateBp), rows: sales.length },
    receivedCents, receivedRateBp, arBalanceCents,
    costCents, expenseCents, taxSurchargeCents, costTotalCents, targetCostCents, costVsTargetBp,
    paidCents, apBalanceCents, gapCents, fundsCents, taxPayableCents,
    safety: profile ? { inclCents: num(profile.safetyInclCents), paidCents: num(profile.safetyPaidCents), usedCents: num(profile.safetyUsedCents), balanceCents: num(profile.safetyInclCents) - num(profile.safetyUsedCents), autoAt: profile.safetyAutoAt || null } : null,
    plan, metrics,
    profileMissing: !profile,
  };
  return { data, accounts };
}

function projectData(db, cfg, params) {
  return projectSnapshot(db, cfg, params).data;
}

/** 构成（compose）：返回 { totalCents, groups:[{key,label,valueCents}], sumCents, diffCents } */
function compose(db, cfg, { book, metric, by, asOf } = {}) {
  const { data, accounts } = projectSnapshot(db, cfg, { book, asOf });
  const to = data.to;
  let totalCents = 0; const groups = [];
  const pushGroup = (key, label, valueCents) => {
    const hit = groups.find(g => g.key === key);
    if (hit) hit.valueCents += valueCents; else groups.push({ key, label, valueCents });
  };

  if (metric === 'contract.total') {
    totalCents = data.contract.inclCents;
    if (data.contract.byRate.length) for (const g of data.contract.byRate) pushGroup(g.key, g.label, g.inclCents);
    else pushGroup('none', '未维护合同档案', 0);
  } else if (metric === 'invoice.total') {
    totalCents = data.invoice.totalCents;
    for (const g of data.invoice.byRate) pushGroup(`rate-${g.rateBp}`, g.label, g.inclCents);
  } else if (metric === 'cost.total') {
    totalCents = data.costTotalCents;
    for (const kind of ['cost', 'expense', 'taxSurcharge']) {
      for (const { row, valueCents } of accounts[kind].items) {
        const seg = String(row.subject_name || '').split('\\').filter(Boolean);
        const name = seg[1] || seg[0] || String(row.subject_code).slice(0, 6);
        const label = kind === 'taxSurcharge' ? '税金及附加' : (kind === 'cost' ? '成本 · ' : '费用 · ') + name;
        pushGroup(label, label, valueCents);
      }
    }
  } else if (metric === 'ar.balance' || metric === 'ap.balance') {
    const account = metric === 'ar.balance' ? accounts.arBalance : accounts.apBalance;
    totalCents = account.totalCents;
    const byMonth = new Map();
    for (const { row, valueCents } of account.items) {
      byMonth.set(row.period, (byMonth.get(row.period) || 0) + valueCents);
    }
    for (const [p, v] of [...byMonth.entries()].sort()) pushGroup(p, p, v);
  } else if (metric === 'funds.total') {
    totalCents = data.fundsCents;
    for (const { row, valueCents } of accounts.funds.items) {
      const c = String(row.subject_code);
      pushGroup(c, `${c} ${String(row.subject_name || '').split('\\').pop()}`, valueCents);
    }
  } else if (metric === 'plan.exec') {
    totalCents = data.plan.settleCents;
    try {
      // 与总额同口径：只按原始计划行分组（调整行不参与结算额，避免重复）
      const rows = db.prepare('SELECT plan_month, IFNULL(SUM(settle_cents),0) s FROM v3_entrust_plan_row WHERE book=? AND is_adjust=0 GROUP BY plan_month ORDER BY plan_month').all(book);
      for (const r of rows) pushGroup(r.plan_month || '未填月份', r.plan_month || '未填月份', num(r.s));
    } catch (e) { /* 无表 */ }
  } else {
    const e = new Error(`未知指标：${metric}`);
    e.code = 'PARAM_INVALID';
    throw e;
  }

  const sumCents = groups.reduce((a, g) => a + g.valueCents, 0);
  return { book, metric, by: by || null, asOf: to, totalCents, groups, sumCents, diffCents: sumCents - totalCents };
}

const METRICS = ['contract.total', 'invoice.total', 'cost.total', 'ar.balance', 'ap.balance', 'funds.total', 'plan.exec'];

module.exports = { METRICS, projectData, compose, normRateBp, rateLabel, leavesOf, salesBelongsTo };
