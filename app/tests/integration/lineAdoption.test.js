'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { load } = require('../../backend/app/config');
const { normalizeYishuiRows, upsertYishuiLines: upsert } = require('../../backend/localwrite/syncDaily')._internals;
const { candidates } = require('../../backend/localwrite/deduction_auto');

const R = load().rules;
const line = {
  invoiceId: 'source-1', invNo: 'T1', proId: '100', proName: 'A', book: 'a', keepNo: null,
  bookPeriod: '2026-01', bookNo: '2', amountTax: 105, noTax: 100, tax: 5, deduction: null,
  operateStatus: R.yishuiStatus.canDeduct[1], billingDate: null, seller: null, commodity: null,
  invType: R.deduction.deductibleTypes[0],
};

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE yishui_invoice_line (
    id INTEGER PRIMARY KEY, source_invoice_id TEXT, inv_no TEXT, pro_id TEXT, pro_name TEXT, keep_no TEXT,
    book TEXT, book_period TEXT, book_no TEXT, amount_tax_cents INTEGER, no_tax_cents INTEGER,
    tax_cents INTEGER, deduction_cents INTEGER, operate_status TEXT, billing_date TEXT, seller TEXT,
    commodity TEXT, inv_type TEXT, fetched_at TEXT, cost_type TEXT);
    CREATE TABLE invoice (invoice_no TEXT, deduction_status TEXT);
    INSERT INTO invoice VALUES ('T1','pending');`);
  return db;
}

test('首次同步在去重前检查同一源 ID 的项目和账簿，不让行顺序决定归属', () => {
  const raw = { ...line, invNo: '12345678' };
  const repeated = { ...raw, invoiceId: ' source-1 ', proId: 100 };
  const normal = normalizeYishuiRows([raw, repeated]);
  assert.equal(normal.lines.length, 1);
  assert.equal(normal.stats.dupSource, 1);
  for (const conflict of [{ proId: '200' }, { book: 'b' }]) {
    const other = { ...repeated, ...conflict };
    for (const rows of [[raw, other], [other, raw]]) {
      assert.throws(() => normalizeYishuiRows(rows), { code: 'YISHUI_LINE_SCOPE_CONFLICT' });
    }
  }
});

test('六字段认领旧行时回填源 ID，保留费用类型，随后可以按项目找到抵扣候选', t => {
  const db = setup(t);
  upsert(db, [{ ...line, invoiceId: null, proId: 100, bookNo: 2 }]);
  db.exec("UPDATE yishui_invoice_line SET cost_type='existing'");
  const pending = () => candidates(db, R, 10, [line.invNo], line.proId);
  assert.equal(pending().length, 0);
  assert.deepEqual(upsert(db, [line]), { inserted: 0, existed: 1, adopted: 1 });
  assert.deepEqual(pending().map(r => [r.lineId, r.ysInvoiceId]), [[1, 'source-1']]);
  assert.equal(db.prepare('SELECT cost_type FROM yishui_invoice_line').get().cost_type, 'existing');
  assert.deepEqual(upsert(db, [line]), { inserted: 0, existed: 1, adopted: 0 });
});

test('同号同额两条明细各自保留 ID，缺 ID 时不能挑一条改写', t => {
  const db = setup(t);
  upsert(db, [{ ...line, invoiceId: null }]);
  db.exec("UPDATE yishui_invoice_line SET source_invoice_id=''");
  const batch = [line, { ...line, invoiceId: 'source-2' }];
  assert.deepEqual(upsert(db, batch), { inserted: 1, existed: 1, adopted: 1 });
  assert.deepEqual(upsert(db, batch), { inserted: 0, existed: 2, adopted: 0 });
  assert.throws(() => upsert(db, [{ ...line, invoiceId: null, deduction: 5 }]), { code: 'YISHUI_LINE_AMBIGUOUS' });
  const rows = db.prepare('SELECT * FROM yishui_invoice_line ORDER BY id').all();
  assert.deepEqual(rows.map(r => [r.source_invoice_id, r.deduction_cents]), [['source-1', null], ['source-2', null]]);
});

test('多个无源 ID 的旧行六字段相同，或同一源 ID 已重复时，不按行号决定归属', t => {
  const db = setup(t);
  upsert(db, [line, { ...line, invoiceId: 'source-2' }]);
  for (const source of [null, line.invoiceId]) {
    db.prepare('UPDATE yishui_invoice_line SET source_invoice_id=?').run(source);
    assert.throws(() => upsert(db, [{ ...line, deduction: 5 }]), { code: 'YISHUI_LINE_AMBIGUOUS' });
    const rows = db.prepare('SELECT source_invoice_id, deduction_cents FROM yishui_invoice_line').all();
    assert.deepEqual(rows.map(r => [r.source_invoice_id, r.deduction_cents]), [[source, null], [source, null]]);
  }
});

test('识别源 ID 后允许同项目变更期间和凭证号，无 ID 的兼容通道不能清除身份', t => {
  const db = setup(t);
  upsert(db, [line]);
  const current = { ...line, bookPeriod: '2026-02', bookNo: '3', deduction: 0 };
  upsert(db, [current]);
  upsert(db, [{ ...current, invoiceId: null, deduction: null, operateStatus: '10' }]);
  const rows = db.prepare('SELECT * FROM yishui_invoice_line').all();
  assert.deepEqual(rows.map(r => [r.source_invoice_id, r.book_period, r.book_no, r.deduction_cents, r.operate_status]),
    [['source-1', '2026-02', '3', 0, '10']]);
});

test('同一源 ID 跨项目或跨账簿时拒绝改归属，调用方可回滚整批', t => {
  const db = setup(t);
  upsert(db, [line]);
  for (const conflict of [{ proId: '200' }, { book: 'b' }, { proId: null }]) {
    db.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => upsert(db, [{ ...line, invoiceId: 'other' }, { ...line, ...conflict, deduction: 5 }]),
        { code: 'YISHUI_LINE_SCOPE_CONFLICT' });
      const row = db.prepare('SELECT * FROM yishui_invoice_line WHERE id=1').get();
      assert.deepEqual([row.pro_id, row.book, row.deduction_cents], ['100', 'a', null]);
    } finally { db.exec('ROLLBACK'); }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM yishui_invoice_line').get().n, 1);
  }
});
