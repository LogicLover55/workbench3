'use strict';
/**
 * 3.0 原生：财务看板读模型（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/financeQuery.js。直接读 v3_ncc_balance / v3_ncc_balance_aux。
 */
const { rt } = require('./_runtime');

/** 某科目期末余额。cents 为借贷净额（借正贷负），debit/credit 保留原始方向金额 */
function bal(book, period, code) {
  const r = rt().repo.get(`SELECT subject_name, end_debit_cents, end_credit_cents FROM v3_ncc_balance
    WHERE book=? AND period=? AND subject_code=?`, [book, period, code]);
  if (!r) return { code, name: null, cents: 0, debitCents: 0, creditCents: 0, missing: true };
  const d = Number(r.end_debit_cents || 0);
  const c = Number(r.end_credit_cents || 0);
  return { code, name: r.subject_name, cents: d - c, debitCents: d, creditCents: c };
}

/** 期末可用期间（该账簿最新有余额的期间） */
function latestPeriod(book) {
  const r = rt().repo.get('SELECT MAX(period) p FROM v3_ncc_balance WHERE book=?', [book]);
  return r ? r.p : null;
}

function periods(book) {
  return rt().repo.all('SELECT DISTINCT period FROM v3_ncc_balance WHERE book=? ORDER BY period DESC', [book])
    .map(r => r.period);
}

function board(q = {}) {
  const repo = rt().repo;
  const book = q.book || (require('./configView').defaultBook() || 'proj_a');
  const period = q.period || latestPeriod(book);
  if (!period) {
    return { book, period: null, empty: true, message: '该账簿没有余额数据（需先跑余额抓取）', cards: [], cost: [], apList: [], staffList: [] };
  }

  const cash = bal(book, period, '100501');
  const reserve = bal(book, period, '101201');
  const arMain = bal(book, period, '112201');
  const arRecv = bal(book, period, '112203');
  const staffLoan = bal(book, period, '122111');
  const apMain = bal(book, period, '2202');
  // 应收账款 = 112201 借 − 112203 贷（112203 的 cents 已是负数，不能再相减）
  const arNet = arMain.debitCents - arRecv.creditCents;

  const cards = [
    { key: 'cash', label: '可用资金', code: '100501', cents: cash.cents, missing: !!cash.missing, note: '100501 期末借方 − 贷方' },
    { key: 'reserve', label: '备用金', code: '101201', cents: reserve.cents, missing: !!reserve.missing, note: '101201 期末' },
    { key: 'ar', label: '应收账款（净）', cents: arNet,
      formula: `${arMain.debitCents} − ${arRecv.creditCents}`, note: '112201 借 − 112203 贷',
      detail: { ar: arMain.debitCents, received: arRecv.creditCents } },
    { key: 'staffLoan', label: '职工借款', code: '122111', cents: staffLoan.cents, note: '122111 借贷净额' },
    { key: 'ap', label: '应付账款（借方净额）', code: '2202', cents: apMain.cents, note: '2202 借 − 贷' },
  ];

  const apDetailCodes = ['220202', '220203', '220205', '220299'];
  const apDetail = apDetailCodes.map(c => bal(book, period, c));

  const leaves = repo.all(`SELECT subject_code, subject_name, end_debit_cents, end_credit_cents
    FROM v3_ncc_balance WHERE book=? AND period=? AND subject_code LIKE '5501%'
      AND subject_name LIKE '%结算额%'`, [book, period]);
  const byGroup = new Map();
  for (const l of leaves) {
    const parts = String(l.subject_name || '').split('\\');
    const group = parts.length >= 2 ? parts[1] : String(l.subject_code).slice(0, 6);
    const v = Number(l.end_debit_cents || 0) - Number(l.end_credit_cents || 0);
    byGroup.set(group, (byGroup.get(group) || 0) + v);
  }
  const cost = [...byGroup.entries()].map(([group, cents]) => ({ group, cents })).sort((a, b) => b.cents - a.cents);
  for (const c of ['640301', '6602', '6603', '6801']) {
    const b = bal(book, period, c);
    cost.push({ group: b.name || c, code: c, cents: b.cents });
  }
  const costTotal = cost.reduce((s, c) => s + c.cents, 0);

  const apList = repo.all(`SELECT aux_name, end_cents FROM v3_ncc_balance_aux
    WHERE book=? AND period=? AND aux_type='ap' AND end_cents<>0
      AND IFNULL(as_of,'') = IFNULL((SELECT MAX(as_of) FROM v3_ncc_balance_aux
        WHERE book=? AND period=? AND aux_type='ap'),'')
    ORDER BY end_cents DESC LIMIT 50`, [book, period, book, period])
    .map(r => ({ name: r.aux_name, cents: Number(r.end_cents || 0) }));

  const staffList = repo.all(`SELECT aux_name, end_cents FROM v3_ncc_balance_aux
    WHERE book=? AND period=? AND aux_type='staff' AND end_cents<>0
      AND IFNULL(as_of,'') = IFNULL((SELECT MAX(as_of) FROM v3_ncc_balance_aux
        WHERE book=? AND period=? AND aux_type='staff'),'')
    ORDER BY end_cents DESC LIMIT 50`, [book, period, book, period])
    .map(r => ({ name: r.aux_name, cents: Number(r.end_cents || 0) }));

  const asOf = repo.get(`SELECT MAX(as_of) a, MAX(pulled_at) p FROM v3_ncc_balance WHERE book=? AND period=?`, [book, period]);

  return {
    book, period,
    availablePeriods: periods(book),
    cards,
    apDetail: apDetail.map(x => ({ code: x.code, name: x.name, cents: x.cents, missing: !!x.missing })),
    cost, costTotal,
    apList, staffList,
    asOf: asOf ? asOf.a : null,
    pulledAt: asOf ? asOf.p : null,
    warnings: cards.filter(c => c.missing).map(c => `科目 ${c.code} 无余额数据`),
  };
}

module.exports = { board, periods, latestPeriod };
