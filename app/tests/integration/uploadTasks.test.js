'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const tasks = require('../../backend/localwrite/upload_tasks');
const queue = require('../../backend/localwrite/post_upload_auto');
const uploader = require('../../backend/localwrite/invoice_upload')._internal;
const dbm = require('../../backend/repo/db');
const sql = fs.readFileSync(path.join(__dirname, '../../db/migrations/0029_post_upload.sql'), 'utf8');

const target = { book: 'A', proId: 'P', deptId: 'D' };
const rows = [{ id: 1, invNo: 'sample' }];
const cfg = {
  books: { books: [{ key: 'A', inScope: true, yishui: { proId: 'P', deptId: 'D' } }] },
  rules: {
    status: { inScopeCode: 'test' },
    deduction: { deductibleTypes: ['type'], preferNonDeductibleTypes: ['type'] },
    yishuiStatus: { canDeduct: ['saved'], collected: ['processed'], codes: { saved: { stage: 'saved' } } },
  },
};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE invoice(id INTEGER PRIMARY KEY, invoice_no, collection_status, seller_name, seller_tax_no,
      buyer_tax_no, updated_at, deduction_status, deductible_cents, invoice_type, tax_cents, total_cents, yishui_id);
    CREATE TABLE oa_document(id INTEGER PRIMARY KEY,project,business_scope,doc_no);
    CREATE TABLE oa_invoice_relation(invoice_id,oa_id);
    CREATE TABLE ncc_voucher(id INTEGER PRIMARY KEY,book,vanished_at);
    CREATE TABLE invoice_voucher_relation(invoice_id,voucher_id);
    CREATE TABLE operation_log(operation_type, object_type, object_id, before_json, after_json, operator, operated_at);
    CREATE TABLE yishui_invoice_line(id INTEGER PRIMARY KEY, inv_no, inv_type, tax_cents, pro_id,
      source_invoice_id, operate_status, billing_date, deduction_cents, fetched_at, pro_name, keep_no,
      book, book_period, book_no, amount_tax_cents, no_tax_cents, seller, commodity, cost_type);
    INSERT INTO invoice(id,invoice_no) VALUES(1,'sample');
    INSERT INTO ncc_voucher VALUES(1,'A',NULL);
    INSERT INTO oa_document VALUES(1,'A','test','doc');
    INSERT INTO yishui_invoice_line(id,inv_no,inv_type,tax_cents,pro_id,source_invoice_id,operate_status,
      billing_date,deduction_cents,fetched_at) VALUES(1,'sample','type',100,'P','source','saved',NULL,NULL,NULL),
      (2,'sample','type',100,'Q','other','saved',NULL,NULL,NULL);
  `);
  const core = require('../../backend/localwrite/_core');
  core.resetCfgCache();
  t.after(core.resetCfgCache);
  t.mock.method(require('../../backend/app/config'), 'load', () => cfg);
  t.mock.method(dbm, 'open', () => ({ prepare: db.prepare.bind(db), exec: db.exec.bind(db), close() {} }));
  const tx = core.withWriteTx;
  const record = () => tx(d => tasks.record(d, rows, target, 'user', 1));
  const read = () => db.prepare('SELECT * FROM v3_upload_task').get();
  return { db, tx, read, record };
}

test('单据或凭证挂票与任务登记同事务，旧库明确提示，已提交但未唤醒仍可找回', async t => {
  const { db, tx, read } = fixture(t);
  assert.equal(dbm.checkV3Only(sql), null);
  assert.equal(tasks.installed(db), false);
  const old = uploader.autoAfterUpload(uploader.prepareAuto(db, 'A', rows));
  assert.equal(old.durable, false);
  assert.match(old.note, /0029/);
  db.exec(sql);
  db.exec(sql);
  const save = d => {
    d.exec('INSERT INTO invoice_voucher_relation VALUES(1,1)');
    return uploader.prepareAuto(d, 'A', rows, 'user');
  };
  assert.throws(() => tx(d => { save(d); throw Error('interrupted'); }), /interrupted/);
  assert.equal(read(), undefined);
  assert.equal(db.prepare('SELECT * FROM invoice_voucher_relation').get(), undefined);
  const pending = tx(save);
  assert.deepEqual(pending.recorded.ids, [1]);
  assert.equal(read().operator, 'user');
  assert.equal(tasks.validTarget(db, read(), cfg), true);
  const steps = [];
  const result = await tasks.processTasks({ tx, perform: async job => { steps.push(job.step); } });
  assert.deepEqual(steps, ['collect', 'details', 'deduction', 'recalc', 'parties']);
  assert.deepEqual(result, { fixed: 1, incomplete: 0, remaining: 0, review: 0 });
  assert.deepEqual(uploader.prepareAuto(db, 'A', rows.concat(rows)).recorded, { ids: [], review: 0, done: 1 });
});

test('同票重复上传和两个执行器同时领取只处理一次，目标变化转人工核对', async t => {
  const { db, tx, read, record } = fixture(t);
  db.exec(sql);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  const a = tasks.processTasks({ tx, ids: record().ids, perform: async ({ step }) => {
    calls.push(step);
    if (step === 'collect') { started.resolve(); await release.promise; }
  } });
  await started.promise;
  const b = await tasks.processTasks({ tx, ids: record().ids, perform: () => calls.push('unexpected') });
  assert.equal(b.fixed, 0);
  assert.equal(b.remaining, 1);
  tx(d => tasks.record(d, rows, { ...target, proId: 'other' }, 'user'));
  release.resolve();
  assert.equal((await a).review, 1);
  assert.deepEqual(calls, ['collect']);
  assert.equal(read().state, 'review');
  assert.deepEqual(record().ids, []);
});

test('租约过期后只接管本地或只读步骤，旧执行者不能写回，外部步骤禁止重发', async t => {
  const { db, tx, read, record } = fixture(t);
  db.exec(sql);
  record();
  const first = tx(d => tasks.claim(d, 1));
  tx(d => tasks.advance(d, first, 'details', 2));
  const next = tx(d => tasks.claim(d, 2 + tasks.LEASE_MS));
  assert.equal(next.step, 'details');
  assert.notEqual(first.owner, next.owner);
  assert.equal(tasks.settle(db, { ...first, step: 'details' }, {}, 4), 'lost');
  assert.equal(tasks.advance(db, next, 'deduction', 3 + tasks.LEASE_MS), true);
  const now = 3 + 2 * tasks.LEASE_MS;
  assert.equal(tasks.settle(db, { ...next, step: 'deduction' }, {}, now), 'lost');
  let calls = 0;
  const report = await tasks.processTasks({ tx, clock: () => now, perform: () => { calls++; } });
  assert.equal(report.review, 1);
  assert.equal(calls, 0);
  assert.equal(read().step, 'deduction');
});

test('入池延迟有退避和上限，重启从缺明细步骤继续，结果未知不重试', async t => {
  const { db, tx, read, record } = fixture(t);
  db.exec(sql);
  record();
  let now = 1;
  const steps = [];
  const run = () => tasks.processTasks({ tx, clock: () => now, perform: ({ step }) => {
    steps.push(step);
    if (step === 'details') return { retry: 'missing' };
  } });
  await run();
  await run();
  assert.deepEqual(steps, ['collect', 'details']);
  now = read().available_at;
  await run();
  now = read().available_at;
  assert.equal((await run()).review, 1);
  assert.deepEqual(steps, ['collect', 'details', 'details', 'details']);
  tx(d => tasks.record(d, [{ id: 2, invNo: 'other' }], target, 'user', now));
  let sends = 0;
  const o = { tx, clock: () => now, perform() { sends++; throw Error('gateway disconnected'); } };
  assert.equal((await tasks.processTasks(o)).review, 2);
  assert.equal((await tasks.processTasks(o)).review, 2);
  assert.equal(sends, 1);
});

test('全库扫描不绕过未完成任务，直通抵扣按项目查询，更新时再查源行及票面', t => {
  const { db, record } = fixture(t);
  db.exec(sql);
  db.exec('INSERT INTO oa_invoice_relation VALUES(1,1)');
  const collect = require('../../backend/localwrite/collect_auto');
  const ded = require('../../backend/localwrite/deduction_auto');
  assert.equal(collect.candidates(db, 10).length, 1);
  assert.equal(ded.candidates(db, cfg.rules, 10).length, 2);
  assert.deepEqual(ded.candidates(db, cfg.rules, 10, []), []);
  record();
  for (const state of ['ready', 'running', 'review']) {
    db.prepare('UPDATE v3_upload_task SET state=?').run(state);
    assert.deepEqual(collect.candidates(db, 10), []);
    assert.deepEqual(ded.candidates(db, cfg.rules, 10), []);
  }
  const cands = ded.candidates(db, cfg.rules, 10, ['sample'], 'P');
  assert.deepEqual(cands.map(c => c.ysInvoiceId), ['source']);
  db.exec("INSERT INTO invoice(id,invoice_no) VALUES(2,'sample')");
  assert.throws(() => ded.writeBack({ ...cands[0], proId: 'Q' }, 8, 'user', 1), /归属/);
  ded.writeBack(cands[0], 8, 'user', 1);
  assert.deepEqual(db.prepare('SELECT deductible_cents n FROM invoice ORDER BY id').all().map(r => r.n), [8, null]);
});

test('任务执行前重查票号、范围、项目与未删除凭证，网关未知结果转人工', async t => {
  const { db, record, read } = fixture(t);
  db.exec(sql);
  record();
  const perform = queue._internal.performUploadStep;
  let calls = 0;
  t.mock.method(require('../../backend/localwrite/collect_auto'), 'run', async opt => {
    calls++;
    assert.equal(opt.invoiceId, 1);
    assert.equal(opt.proId, 'P');
    assert.deepEqual(opt.invNos, ['sample']);
    return { items: [{ result: 'write_unknown' }] };
  });
  const job = read();
  assert.ok((await perform(job)).review);
  db.exec('INSERT INTO invoice_voucher_relation VALUES(1,1)');
  assert.ok((await perform(job)).review);
  assert.equal(calls, 1);
  db.exec("UPDATE ncc_voucher SET vanished_at='gone'");
  assert.equal(tasks.validTarget(db, job, cfg), false);
  db.exec('INSERT INTO oa_invoice_relation VALUES(1,1)');
  assert.equal(tasks.validTarget(db, job, cfg), true);
  assert.equal(tasks.validTarget(db, { ...job, dept_id: 'other' }, cfg), false);
  db.exec("UPDATE oa_document SET project='B'");
  assert.equal(tasks.validTarget(db, job, cfg), false);
  db.exec("UPDATE oa_document SET project='A', business_scope='out'");
  assert.equal(tasks.validTarget(db, job, cfg), false);
  db.exec("UPDATE oa_document SET business_scope='test'; INSERT INTO invoice(id,invoice_no) VALUES(2,'sample')");
  assert.ok((await perform(job)).review);
  assert.equal(calls, 1);
});

test('购销方精确匹配且只补仍缺失的列，查询期间的人工值保留', t => {
  const { db, tx } = fixture(t);
  const { selectGoods, fillEmpty } = require('../../backend/localwrite/invoice_parties')._internal;
  const goods = { invoiceNumber: 'sample', invoiceProjectId: 'P' };
  const other = { ...goods, proId: 'Q', invoiceProjectId: 'Q' };
  assert.equal(selectGoods([other, goods], 'sample', 'P'), goods);
  assert.equal(selectGoods([goods, other], 'sample'), null);
  assert.equal(selectGoods([goods], 'sam', 'P'), null);
  assert.equal(selectGoods([{ ...goods, proId: 'Q' }], 'sample', 'P'), null);
  db.exec("UPDATE invoice SET seller_name='manual'");
  const input = { id: 1, invoice_no: 'sample' };
  const set = tx(d => fillEmpty(d, input, { seller_name: 'other', seller_tax_no: 'test' }, 'user'));
  assert.deepEqual(set, { seller_tax_no: 'test' });
  assert.equal(db.prepare('SELECT seller_name FROM invoice').get().seller_name, 'manual');
  assert.equal(tx(d => fillEmpty(d, input, set)), null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM operation_log').get().n, 1);
});

test('凭证上传仅登记未唤醒，巡检能从头完成采集、明细、抵扣和购销方，随后不再提交', async t => {
  const { db, tx, read } = fixture(t);
  db.exec(sql);
  db.exec('DELETE FROM yishui_invoice_line');
  tx(d => {
    d.exec('INSERT INTO invoice_voucher_relation VALUES(1,1)');
    uploader.prepareAuto(d, 'A', rows, 'user');
  });
  const rt = require('../../backend/gateway/runtime');
  const adapter = require('../../backend/gateway/adapters/yishui_real');
  const calls = [];
  t.mock.method(rt, 'ensureLocal', () => {});
  t.mock.method(rt, 'isLive', () => true);
  t.mock.method(rt, 'submit', async (system, action, request) => {
    calls.push([system, action, request.proId, request.ysInvoiceId]);
    return { status: 'verified', verify: { readback: { deductionCents: 20 } } };
  });
  t.mock.method(adapter, 'rowsByInvoiceNo', async invNo => {
    const row = { invNo, proId: 'P', ysInvoiceId: 'source', operateStatus: 'saved', invType: 'type',
      taxCents: 100, totalCents: 1000, noTaxCents: 900, deductionCents: null, bookPeriod: null, bookNo: null,
      proName: null, keepNo: null, billingDate: null, seller: null };
    return [row, { ...row, proId: 'Q', ysInvoiceId: 'other' }];
  });
  t.mock.method(adapter, 'lookupByInvoiceNo', async invoiceNumber => ({
    rows: [{ invoiceNumber, invoiceProjectId: 'P', salesTaxName: 'synthetic' }],
  }));
  // 仅在所有网关、查询和数据库已替换后模拟工作进程。
  t.mock.method(rt, 'inTestRunner', () => false);
  const out = await queue.recover();
  assert.equal(out.fixed, 1, JSON.stringify(read()));
  assert.equal((await queue.recover()).fixed, 0);
  assert.deepEqual(await queue.drain(), { drained: true, rounds: 0 });
  assert.deepEqual(calls, [['yishui', 'collect', 'P', 'source'], ['yishui', 'deduction', 'P', 'source']]);
  assert.equal(read().state, 'done');
  const inv = db.prepare('SELECT * FROM invoice').get();
  assert.equal(inv.deductible_cents, 20);
  assert.equal(inv.seller_name, 'synthetic');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM yishui_invoice_line').get().n, 1);
});
