'use strict';
/**
 * 3.0 原生：易税 × NCC 三块比对读模型（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/compareQuery.js。直接读 v3_ 视图与 rt().cfg.rules.compare。
 *
 * 期间口径：单月取 ncc_balance 该 period 的 debit/credit（本期发生）；ALL 不限期间（全年累计）。
 * 金额：内部一律 INTEGER 分；容差取 compare.json（3.0 为 0）。
 */
const { rt } = require('./_runtime');

const C = () => ((rt().cfg.rules || {}).compare) || {};

function bookLabel(book) {
  const b = (rt().cfg.books.books || []).find(x => x.key === book);
  return (b && b.label) || book;
}

function periodClause(col, period, where, args) {
  if (period && period !== 'ALL') { where.push(`${col}=?`); args.push(period); }
}

function nccOcc(book, period, codes) {
  if (!codes || !codes.length) return { dr: 0, cr: 0, exists: false, rows: [] };
  const where = ['book=?', `subject_code IN (${codes.map(() => '?').join(',')})`];
  const args = [book, ...codes];
  periodClause('period', period, where, args);
  const rows = rt().repo.all(`SELECT subject_code code, subject_name name,
      SUM(debit_cents) dr, SUM(credit_cents) cr,
      COUNT(*) n
    FROM v3_ncc_balance WHERE ${where.join(' AND ')}
    GROUP BY subject_code ORDER BY subject_code`, args);
  const dr = rows.reduce((s, r) => s + Number(r.dr || 0), 0);
  const cr = rows.reduce((s, r) => s + Number(r.cr || 0), 0);
  return { dr, cr, exists: rows.length > 0, rows };
}

function periods(book) {
  return rt().repo.all('SELECT DISTINCT period FROM v3_ncc_balance WHERE book=? ORDER BY period DESC', [book])
    .map(r => r.period);
}

// ---------------- 销项 ----------------
function sales(book, period) {
  const repo = rt().repo;
  const where = ['book=?'];
  const args = [book];
  periodClause('period', period, where, args);
  const w = where.join(' AND ');

  const tot = repo.get(`SELECT COUNT(*) n, SUM(no_tax_cents) noTax, SUM(tax_cents) tax,
      SUM(amount_tax_cents) amountTax FROM v3_yishui_sales_line WHERE ${w}`, args);
  const byP = repo.all(`SELECT IFNULL(purchaser,'（未知甲方）') purchaser, COUNT(*) n,
      SUM(no_tax_cents) noTax, SUM(tax_cents) tax, SUM(amount_tax_cents) amountTax
    FROM v3_yishui_sales_line WHERE ${w}
    GROUP BY 1 ORDER BY 5 DESC`, args);
  const rows = repo.all(`SELECT inv_no, purchaser, contract, no_tax_cents, tax_cents, amount_tax_cents,
      tax_rate, billing_date, period FROM v3_yishui_sales_line WHERE ${w}
    ORDER BY billing_date DESC LIMIT 300`, args);

  const cf = C();
  const income = nccOcc(book, period, cf.incomeSubjectCodes || ['6001']);
  const outTax = nccOcc(book, period, cf.outputTaxSubjectCodes || ['22211107']);

  return {
    ys: {
      count: tot.n || 0,
      noTaxCents: tot.noTax || 0, taxCents: tot.tax || 0, amountTaxCents: tot.amountTax || 0,
      byPurchaser: byP.map(p => ({
        purchaser: p.purchaser, count: p.n,
        noTaxCents: p.noTax || 0, taxCents: p.tax || 0, amountTaxCents: p.amountTax || 0,
      })),
      rows: rows.map(r => ({
        invNo: r.inv_no, purchaser: r.purchaser, contract: r.contract,
        noTaxCents: r.no_tax_cents, taxCents: r.tax_cents, amountTaxCents: r.amount_tax_cents,
        taxRate: r.tax_rate, billingDate: r.billing_date, period: r.period,
      })),
    },
    ncc: {
      income: { drCents: income.dr, crCents: income.cr, exists: income.exists, codes: cf.incomeSubjectCodes || ['6001'] },
      outputTax: { drCents: outTax.dr, crCents: outTax.cr, exists: outTax.exists, codes: cf.outputTaxSubjectCodes || ['22211107'] },
    },
    compare: [
      { key: 'salesNoTax', label: '开票金额（不含税）',
        ysCents: tot.noTax || 0, nccCents: income.exists ? income.cr : null, nccCodes: cf.incomeSubjectCodes || ['6001'] },
      { key: 'salesTax', label: '开票税额',
        ysCents: tot.tax || 0, nccCents: outTax.exists ? outTax.cr : null, nccCodes: cf.outputTaxSubjectCodes || ['22211107'] },
    ],
  };
}

// ---------------- 进项 ----------------
const DEDUP_SQL = 'id IN (SELECT MAX(id) FROM v3_yishui_invoice_line GROUP BY inv_no)';

function purchase(book, period) {
  const repo = rt().repo;
  const rules = rt().cfg.rules || {};
  const cf = C();
  const pc = cf.purchase || {};
  const statuses = (pc.submittedStatuses && pc.submittedStatuses.length)
    ? pc.submittedStatuses : rules.yishuiStatus.submitted.map(String);
  const ph = statuses.map(() => '?').join(',');

  const where = ['book=?', DEDUP_SQL, `operate_status IN (${ph})`];
  const args = [book, ...statuses];
  periodClause('book_period', period, where, args);
  const w = where.join(' AND ');

  const tot = repo.get(`SELECT COUNT(*) n, COALESCE(SUM(no_tax_cents),0) noTax,
      COALESCE(SUM(tax_cents),0) tax, COALESCE(SUM(amount_tax_cents),0) total
    FROM v3_yishui_invoice_line WHERE ${w}`, args);
  const bySeller = repo.all(`SELECT CASE WHEN seller IS NULL OR seller='' OR seller='空' THEN '（未知销方）' ELSE seller END seller,
      COUNT(*) n, COALESCE(SUM(no_tax_cents),0) noTax, COALESCE(SUM(tax_cents),0) tax,
      COALESCE(SUM(amount_tax_cents),0) total
    FROM v3_yishui_invoice_line WHERE ${w}
    GROUP BY 1 ORDER BY 5 DESC LIMIT 50`, args);
  const rows = repo.all(`SELECT inv_no, seller, billing_date, book_period, book_no, keep_no,
      no_tax_cents, tax_cents, amount_tax_cents, operate_status, inv_type
    FROM v3_yishui_invoice_line WHERE ${w}
    ORDER BY tax_cents DESC, billing_date LIMIT 300`, args);

  const noPeriod = repo.get(`SELECT COUNT(*) n FROM v3_yishui_invoice_line
    WHERE book=? AND ${DEDUP_SQL} AND operate_status IN (${ph})
      AND (book_period IS NULL OR book_period='')`, [book, ...statuses]).n;

  const codes = (cf.inputTaxSubjectCodes || {})[book] || [];
  const inTax = nccOcc(book, period, codes);

  const ded = rules.deduction || {};
  const dedTypes = ded.deductibleTypes || [];
  let dedAgg = { n: 0, tax: 0, known: false };
  let nonDedAgg = { n: 0, tax: 0 };
  if (dedTypes.length) {
    const ph2 = dedTypes.map(() => '?').join(',');
    const d = repo.get(`SELECT COUNT(*) n, COALESCE(SUM(tax_cents),0) tax
      FROM v3_yishui_invoice_line WHERE ${w} AND inv_type IN (${ph2})`, [...args, ...dedTypes]);
    const nd = repo.get(`SELECT COUNT(*) n, COALESCE(SUM(tax_cents),0) tax
      FROM v3_yishui_invoice_line WHERE ${w} AND (inv_type IS NULL OR inv_type NOT IN (${ph2}))`,
      [...args, ...dedTypes]);
    dedAgg = { n: d.n || 0, tax: d.tax || 0, known: true };
    nonDedAgg = { n: nd.n || 0, tax: nd.tax || 0 };
  }

  return {
    ys: {
      count: tot.n || 0,
      noTaxCents: tot.noTax || 0, taxCents: tot.tax || 0, totalCents: tot.total || 0,
      deductCount: dedAgg.n, deductTaxCents: dedAgg.tax,
      nonDeductCount: nonDedAgg.n, nonDeductTaxCents: nonDedAgg.tax,
      noPeriodCount: noPeriod || 0,
      bySeller: bySeller.map(s => ({
        seller: s.seller, count: s.n,
        noTaxCents: s.noTax || 0, taxCents: s.tax || 0, totalCents: s.total || 0,
      })),
      rows: rows.map(r => ({
        invNo: r.inv_no, seller: r.seller, billingDate: r.billing_date,
        bookPeriod: r.book_period, bookNo: r.book_no, keepNo: r.keep_no,
        noTaxCents: r.no_tax_cents, taxCents: r.tax_cents, totalCents: r.amount_tax_cents,
        status: r.operate_status,
      })),
    },
    ncc: {
      inputTax: { drCents: inTax.dr, crCents: inTax.cr, exists: inTax.exists, codes, rows: inTax.rows },
    },
    compare: [{
      key: 'inputTax', label: '进项税额（可抵扣票种）',
      ysCents: dedAgg.known ? dedAgg.tax : (tot.tax || 0),
      nccCents: codes.length === 0 ? null : (inTax.exists ? inTax.dr : 0),
      nccCodes: codes,
      note: codes.length === 0 ? '该账簿未配置进项税额科目（见 config/rules/compare.json）'
        : (nonDedAgg.tax ? `已排除不可抵扣票 ${nonDedAgg.n} 张、税额 ${(nonDedAgg.tax / 100).toFixed(2)} 元（普票/形式发票等，NCC 按价税合计全额进成本，不拆进项）` : undefined),
    }],
    source: '易税·已提交发票（按所属期，仅计可抵扣票种）',
    periodBasis: '易税按「已提交的所属期」归月，NCC 按记账月份 —— 两边同期才可比，不再用开票日期',
  };
}

// ---------------- 成本构成 ----------------
function cost(book, period) {
  const repo = rt().repo;
  const cf = C();
  const costCfg = cf.cost || {};
  const includePrefix = costCfg.includePrefix || ['5', '6'];
  const exclude = new Set(costCfg.excludeCodes || []);

  const where = ['book=?'];
  const args = [book];
  periodClause('period', period, where, args);
  const agg = repo.all(`SELECT subject_code code, subject_name name, SUM(amount_cents) amt
    FROM v3_yishui_cost_line WHERE ${where.join(' AND ')}
    GROUP BY subject_code`, args);

  const allCodes = agg.map(a => String(a.code));
  const parentSet = new Set(allCodes.filter(c => allCodes.some(o => o !== c && o.startsWith(c))));

  const nameOf = {};
  for (const s of repo.all('SELECT code, name FROM v3_yishui_cost_subject')) nameOf[String(s.code)] = s.name;
  for (const a of agg) if (!nameOf[String(a.code)] && a.name) nameOf[String(a.code)] = a.name;

  const amtOf = {};
  for (const a of agg) amtOf[String(a.code)] = Number(a.amt || 0);

  const headerCodes = allCodes.filter(c =>
    !parentSet.has(c) && !exclude.has(c) && includePrefix.some(p => c.startsWith(p)));

  const nccMap = {};
  if (headerCodes.length) {
    const w2 = ['book=?', `subject_code IN (${headerCodes.map(() => '?').join(',')})`];
    const a2 = [book, ...headerCodes];
    periodClause('period', period, w2, a2);
    for (const r of repo.all(`SELECT subject_code code, SUM(debit_cents) dr, SUM(credit_cents) cr,
        COUNT(*) n FROM v3_ncc_balance WHERE ${w2.join(' AND ')} GROUP BY subject_code`, a2)) {
      nccMap[String(r.code)] = { dr: Number(r.dr || 0), cr: Number(r.cr || 0), n: r.n };
    }
  }

  const rows = [];
  for (const code of headerCodes) {
    const ysAmt = amtOf[code] || 0;
    const ncc = nccMap[code];
    const nccDr = ncc ? ncc.dr : null;
    const nccCr = ncc ? ncc.cr : 0;
    if (!ysAmt && !nccDr && !nccCr) continue;
    rows.push({
      code, name: nameOf[code] || code,
      ysCents: ysAmt,
      nccDrCents: nccDr, nccCrCents: nccCr,
      diffCents: nccDr == null ? null : ysAmt - nccDr,
    });
  }
  rows.sort((a, b) => (Math.abs(b.diffCents || 0) - Math.abs(a.diffCents || 0)) || (b.ysCents - a.ysCents));

  return {
    rows,
    headerCount: headerCodes.length,
    source: '易税·项目成本费用统计表（表头科目）↔ NCC 同编号科目借方发生额',
    totals: {
      ysCents: rows.reduce((s, r) => s + r.ysCents, 0),
      nccDrCents: rows.reduce((s, r) => s + (r.nccDrCents || 0), 0),
      diffCents: rows.reduce((s, r) => s + (r.diffCents || 0), 0),
    },
  };
}

// ---------------- 差异下钻 ----------------
function drill({ book, period, code, limit = 200 }) {
  if (!code) return { error: '缺 code' };
  const repo = rt().repo;
  const where = ['v.book=?', '(l.subject_code=? OR l.subject_code LIKE ?)'];
  const args = [book, code, code + '%'];
  // ncc_voucher.period 是两位月份（'09'），年份在 fiscal_year
  if (period && period !== 'ALL') {
    const m = String(period).match(/^(\d{4})-(\d{2})$/);
    if (m) { where.push('v.fiscal_year=?'); args.push(Number(m[1])); where.push('v.period=?'); args.push(m[2]); }
  }
  args.push(Math.min(500, Number(limit) || 200));

  const lines = repo.all(`SELECT v.id voucher_id, v.period, v.voucher_no, v.voucher_date, v.summary,
      l.subject_code, l.subject_name, l.debit_cents, l.credit_cents
    FROM v3_ncc_voucher_line_active l JOIN v3_ncc_voucher_active v ON v.id=l.voucher_id AND v.vanished_at IS NULL
    WHERE ${where.join(' AND ')}
    ORDER BY v.period, v.voucher_no LIMIT ?`, args);

  const subj = repo.get('SELECT code,name,path FROM v3_yishui_cost_subject WHERE code=?', [code]);
  const nccBal = repo.get(`SELECT subject_name, SUM(debit_cents) dr, SUM(credit_cents) cr
    FROM v3_ncc_balance WHERE book=? AND subject_code=? ${period && period !== 'ALL' ? 'AND period=?' : ''}
    GROUP BY subject_code`, period && period !== 'ALL' ? [book, code, period] : [book, code]);

  return {
    code,
    name: (subj && subj.name) || (nccBal && nccBal.subject_name) || code,
    path: (subj && subj.path) || null,
    lines: lines.map(l => ({
      voucherId: l.voucher_id, period: l.period, voucherNo: l.voucher_no, voucherDate: l.voucher_date,
      summary: l.summary, subjectCode: l.subject_code, subjectName: l.subject_name,
      debitCents: l.debit_cents, creditCents: l.credit_cents,
    })),
    ncc: nccBal ? { drCents: Number(nccBal.dr || 0), crCents: Number(nccBal.cr || 0) } : null,
    count: lines.length,
  };
}

// ---------------- 汇总 ----------------
function periodHasData(book, p) {
  const repo = rt().repo;
  const s = repo.get('SELECT COUNT(*) n FROM v3_yishui_sales_line WHERE book=? AND period=?', [book, p]).n;
  if (s > 0) return true;
  const c = repo.get('SELECT COUNT(*) n FROM v3_yishui_cost_line WHERE book=? AND period=?', [book, p]).n;
  return c > 0;
}

function overview(book, period) {
  const repo = rt().repo;
  const cf = C();
  const ps = periods(book);
  let p = period;
  if (!p) p = ps.find(x => periodHasData(book, x)) || ps[0] || null;
  const hasPeriod = p === 'ALL' ? ps.length > 0 : ps.includes(p);
  return {
    book,
    label: bookLabel(book),
    period: p,
    periods: ps,
    hasBalance: hasPeriod && ps.length > 0,
    toleranceCents: Number(cf.toleranceCents),
    sales: sales(book, p),
    purchase: purchase(book, p),
    cost: cost(book, p),
    pulledAt: {
      sales: (repo.get('SELECT MAX(pulled_at) p FROM v3_yishui_sales_line') || {}).p || null,
      cost: (repo.get('SELECT MAX(pulled_at) p FROM v3_yishui_cost_line') || {}).p || null,
      balance: (repo.get('SELECT MAX(pulled_at) p FROM v3_ncc_balance WHERE book=?', [book]) || {}).p || null,
    },
  };
}

module.exports = { overview, sales, purchase, cost, drill, periods };
