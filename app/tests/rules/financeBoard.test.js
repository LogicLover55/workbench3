'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../../backend/app/config');
const runtime = require('../../backend/app/queries/_runtime');

function setup(t, patch) {
  const cfg = load();
  t.after(() => runtime.close());
  return runtime.init({ cfg: { ...cfg, rules: { ...cfg.rules, ...patch } },
    db: { readOnlyMode: true, prepare() { throw new Error('unexpected DB access'); }, close() {} } });
}

test('替换看板科目后查询、注释和金额保持一致，按借方减贷方计算应收', t => {
  const f = { cash: '10', reserve: '20', arMain: '30', arRecv: '31', staffLoan: '40', apMain: '50',
    apDetailCodes: ['501', '502'], costPrefix: '60', settlementKeyword: 'test', extraCostCodes: ['70'] };
  const env = setup(t, { financeBoard: f });
  const queried = [];
  env.repo = {
    get(sql, params) {
      if (!sql.includes('subject_code=?')) return null;
      const code = params[2];
      queried.push(code);
      return { end_debit_cents: code === f.arMain ? 90 : 12, end_credit_cents: code === f.arRecv ? 45 : 2 };
    },
    all(sql, params) {
      if (!sql.includes('subject_code LIKE')) return [];
      assert.match(sql, /subject_code LIKE \?\s+AND subject_name LIKE \?/);
      assert.deepEqual(params, [env.cfg.books.scope.defaultBook, '2000-01', '60%', '%test%']);
      return [{ subject_code: '601', end_debit_cents: 20 }];
    },
  };
  const report = require('../../backend/app/queries/finance').board({ period: '2000-01' });
  assert.deepEqual(queried, ['10', '20', '30', '31', '40', '50', '501', '502', '70']);
  assert.deepEqual(report.cards.map(c => c.cents), [10, 10, 45, 10, 10]);
  assert.equal(report.cards.find(c => c.key === 'ar').note, '30 借 − 31 贷');
  assert.deepEqual(report.apDetail.map(c => c.code), f.apDetailCodes);
  assert.equal(report.costTotal, 30);
});

test('凭证待办的范围、状态和账簿按配置绑定到参数', t => {
  const status = { inScopeCode: 'inside', todoGroups: [{ key: 'voucher', states: ['example'] }] };
  const env = setup(t, { status, processTypes: { types: { report: {}, unsupported: {} } } });
  env.legacyRepo = { all(sql, params) {
    assert.match(sql, /d\.business_scope=\?/);
    assert.match(sql, /d\.processing_status IN \(\?\)/);
    assert.deepEqual(params, ['inside', 'report', 'example', 'any_book', 5]);
    return [];
  } };
  const { pending } = require('../../backend/app/queries/services/voucherDraftService');
  assert.deepEqual(pending({ book: 'any_book', limit: 5 }), { total: 0, items: [] });
});
