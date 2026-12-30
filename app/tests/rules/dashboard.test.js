'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { load } = require('../../backend/app/config');
const { projectData, compose } = require('../../backend/app/queries/board/metrics');

function balances(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE ncc_balance (book, period, subject_code, subject_name, debit_cents, credit_cents)');
  const add = db.prepare('INSERT INTO ncc_balance VALUES (?,?,?,?,?,?)');
  for (const [code, debit, credit, period = '2026-01', book = 'demo'] of [
    ['5501', 50, 0], ['550101', 20, 8], ['550102', 30, 4],
    ['6602', 5, 1], ['6603', 6, 1], ['6403', 7, 3], ['2221', 2, 9],
    ['1001', 70, 1], ['1002', 40, 8], ['100401', 80, 20],
    ['1122', 80, 5], ['1122', 2, 12, '2026-02'], ['220201', 6, 23],
    ['999901', 10, 5], ['550101', 999, 0, '2026-03'], ['550102', 999, 0, '2026-01', 'other'],
  ]) add.run(book, period, code, 'demo', debit, credit);
  return db;
}

const params = { book: 'demo', asOf: '2026-02' };
test('驾驶舱只汇总本账簿截止月内末级科目，下钻与各卡片逐分相等', t => {
  const cfg = load();
  const db = balances(t);
  const data = projectData(db, cfg, params);
  assert.deepEqual(data.months, ['2026-01', '2026-02']);
  assert.deepEqual([data.costCents, data.expenseCents, data.taxSurchargeCents], [50, 11, 7]);
  assert.deepEqual([data.receivedCents, data.paidCents, data.taxPayableCents], [80, 28, 7]);
  for (const [metric, expected] of Object.entries({ 'cost.total': 68, 'ar.balance': 65, 'ap.balance': 17, 'funds.total': 161 })) {
    assert.equal(data.metrics.find(m => m.key === metric).valueCents, expected);
    const detail = compose(db, cfg, { ...params, metric });
    assert.equal(detail.sumCents, expected);
    assert.equal(detail.diffCents, 0);
    if (metric === 'ar.balance') assert.deepEqual(detail.groups.map(g => g.valueCents), [75, -10]);
  }
});

test('改动驾驶舱前缀立即作用于卡片和下钻，不读取财务看板的同名科目', t => {
  const dashboard = structuredClone(load().rules.dashboard);
  dashboard.accounts.cost.prefixes = ['9999'];
  const cfg = { rules: { dashboard } };
  const detail = compose(balances(t), cfg, { ...params, metric: 'cost.total' });
  assert.equal(detail.totalCents, 28);
  assert.equal(detail.sumCents, 28);
});
