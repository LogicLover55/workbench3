'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { create, VIEW_OF } = require('../../backend/repo/readRepo');
const { samples, casesOf } = require('../../tools/p3_samples');
const { voucherIndexes } = require('../../backend/fetchers/v1/oa_form_fetch');

const registry = {
  books: [{ key: 'off', inScope: false }, { key: 'one', inScope: true }, { key: 'two', inScope: true }],
  scope: { defaultBook: 'two' },
};
const view = name => VIEW_OF[name];

test('P3 使用默认账簿中有有效分录的最新期间，财务看板覆盖全部启用账簿', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE v3_ncc_voucher_active(id, book, fiscal_year, period, vanished_at);
    CREATE TABLE v3_ncc_voucher_line_active(voucher_id, subject_code);
    CREATE TABLE v3_invoice_voucher_relation_active(voucher_id);
    CREATE TABLE v3_oa_document(id, business_scope, process_type);
    CREATE TABLE v3_oa_invoice_relation(oa_id, invoice_id);
    CREATE TABLE v3_invoice(id, invoice_type);
    CREATE TABLE v3_invoice_handover(id, batch_no);
    INSERT INTO v3_ncc_voucher_active VALUES
      (1,'one',2031,10,NULL), (2,'two',2025,1,NULL), (3,'two',2025,9,NULL),
      (4,'two',2025,11,NULL), (5,'two',2025,12,'gone'), (6,'off',2032,1,NULL);
    INSERT INTO v3_ncc_voucher_line_active VALUES
      (1,'X'), (2,'A'), (3,'B'), (4,' '), (5,'C'), (6,'D');
    INSERT INTO v3_invoice_voucher_relation_active VALUES (1), (3);
  `);
  for (const name of ['voucher_draft', 'transfer_batch', 'reserve_batch', 'closing_run']) {
    db.exec(`CREATE TABLE ${view(name)}(id)`);
  }
  const repo = create(db);
  const s = samples(repo, view, registry);
  assert.equal(s.voucherId, 3);
  assert.equal(s.voucherIdPlain, 4);
  assert.deepEqual(casesOf('/api/finance/board', s).map(c => c.query.book), ['one', 'two']);
  assert.deepEqual(casesOf('/api/compare/drill', s)[0].query, { book: 'two', period: '2025-09', code: 'B' });
  assert.equal(casesOf('/api/workbench/summary', s)[1].query.project, 'two');
  db.exec('DELETE FROM v3_ncc_voucher_line_active WHERE voucher_id IN (2,3)');
  assert.throws(() => samples(repo, view, registry), /two.*期间和科目/);
});

test('默认账簿停用时不查询，OA 补抓只读取启用账簿的索引', () => {
  assert.throws(() => samples({}, view, { ...registry, scope: { defaultBook: 'off' } }), /defaultBook/);
  const files = [];
  const indexes = voucherIndexes(registry, file => {
    files.push(file);
    return file === 'ncc_index_two.json' ? { vouchers: [1] } : null;
  });
  assert.deepEqual(files, ['ncc_index_one.json', 'ncc_index_two.json']);
  assert.deepEqual(indexes, { two: [1] });
  assert.throws(() => voucherIndexes({ books: [] }), /没有启用/);
});
