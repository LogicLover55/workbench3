'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const collect = require('../../backend/localwrite/collect_auto');

// 仅使用合成数据。让候选查询和回写执行真实 SQL，运行时和易税接口全部替换。
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE invoice(id INTEGER PRIMARY KEY, invoice_no TEXT, invoice_type TEXT,
      collection_status TEXT, tax_cents INTEGER, total_cents INTEGER, yishui_id TEXT, updated_at TEXT);
    CREATE TABLE oa_document(id INTEGER PRIMARY KEY, project TEXT, doc_no TEXT, business_scope TEXT);
    CREATE TABLE oa_invoice_relation(invoice_id INTEGER, oa_id INTEGER);
    INSERT INTO invoice(id, invoice_no) VALUES (1, 'mock');
    INSERT INTO oa_document VALUES (1, 'A', 'a1', 'test_scope'), (2, 'A', 'a2', 'test_scope'),
      (3, 'B', 'b', 'test_scope'), (4, NULL, 'missing', 'test_scope'), (5, 'B', 'outside', 'out_of_scope');
  `);
  const core = require('../../backend/localwrite/_core');
  core.resetCfgCache();
  t.after(core.resetCfgCache);
  t.mock.method(require('../../backend/app/config'), 'load', () => ({
    books: { books: [
      { key: 'A', inScope: true, yishui: { proId: 'P', deptId: 'D' } },
      { key: 'B', inScope: true, yishui: { proId: 'Q', deptId: 'D' } },
    ] },
    rules: { status: { inScopeCode: 'test_scope' }, yishuiStatus: require('../../config/rules/yishui-status.json') },
  }));
  t.mock.method(require('../../backend/repo/db'), 'open', () => ({
    prepare: db.prepare.bind(db), exec: db.exec.bind(db), close() {},
  }));
  const calls = [];
  const adapter = require('../../backend/gateway/adapters/yishui_real');
  t.mock.method(adapter, 'rowsByInvoiceNo', async invNo => {
    calls.push(invNo);
    return [{ invNo, proId: 'P', ysInvoiceId: 'P-ROW', operateStatus: '05' }];
  });
  t.mock.method(adapter, 'lookupByInvoiceNo', async () => { calls.push('fallback'); return { rows: [] }; });
  const rt = require('../../backend/gateway/runtime');
  t.mock.method(rt, 'ensureLocal', () => {});
  t.mock.method(rt, 'isLive', () => true);
  t.mock.method(rt, 'submit', async () => { calls.push('submit'); return { status: 'verified' }; });
  const ids = () => db.prepare('SELECT yishui_id FROM invoice ORDER BY id').all().map(x => x.yishui_id);
  return { db, calls, ids };
}

const direct = { invNos: ['mock'], proId: 'P' };
async function expectSkipped(opt, reason) {
  const out = await collect.run(opt);
  assert.ok(out.candidates > 0);
  assert.equal(out.skipped, out.candidates);
  assert.equal(out.tried, 0);
  assert.equal(out.failed, 0);
  for (const item of out.items) {
    assert.equal(item.result, 'skipped');
    assert.match(item.reason, reason);
  }
}

test('同号另有已采集或不在候选范围的票面，两种入口均不按号推断', async t => {
  const { db, calls, ids } = fixture(t);
  db.exec(`INSERT INTO oa_invoice_relation VALUES (1, 1);
    INSERT INTO invoice(id, invoice_no, collection_status) VALUES (2, 'mock', 'collected')`);
  await expectSkipped({ limit: 1 }, /同号/);
  await expectSkipped(direct, /同号/);
  assert.deepEqual(calls, []);
  assert.deepEqual(ids(), [null, null]);
});

test('同一票面关联的项目有冲突或缺失时，不受关联顺序和范围筛选影响', async t => {
  const { db, calls, ids } = fixture(t);
  for (const linked of [[1, 3], [3, 1], [1, 4], [1, 5], [4]]) {
    db.exec('DELETE FROM oa_invoice_relation');
    for (const oa of linked) db.prepare('INSERT INTO oa_invoice_relation VALUES (1, ?)').run(oa);
    await expectSkipped({}, /项目/);
    await expectSkipped(direct, /项目/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(ids(), [null]);
});

test('直通目标与已关联的 OA 项目不符、仅关联范围外单据或本地无票面时跳过', async t => {
  const { db, calls, ids } = fixture(t);
  db.exec('INSERT INTO oa_invoice_relation VALUES (1, 3)');
  await expectSkipped(direct, /项目/);
  db.exec('UPDATE oa_invoice_relation SET oa_id = 5');
  await expectSkipped({ ...direct, proId: 'Q' }, /范围/);
  await expectSkipped({ ...direct, invNos: ['missing'] }, /本地.*票面/);
  assert.deepEqual(calls, []);
  assert.deepEqual(ids(), [null]);
});

test('同一项目多单只采集一次，无关联的唯一票面仍允许指定白名单项目直通', async t => {
  const { db, calls, ids } = fixture(t);
  db.exec(`INSERT INTO oa_invoice_relation VALUES (1, 1), (1, 2);
    INSERT INTO invoice(id, invoice_no) VALUES (2, 'standalone')`);
  assert.equal((await collect.run()).candidates, 1);
  assert.deepEqual(ids(), ['P-ROW', null]);
  await collect.run({ ...direct, invNos: ['standalone', 'standalone'] });
  assert.deepEqual(calls, ['mock', 'standalone']);
  assert.deepEqual(ids(), ['P-ROW', 'P-ROW']);
});
