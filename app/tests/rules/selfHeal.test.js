'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../../backend/localwrite/_core');
const dbm = require('../../backend/repo/db');
const heal = require('../../backend/localwrite/self_heal');
const queue = require('../../backend/localwrite/post_upload_auto');
const tail = require('../../backend/localwrite/post_sync');
const daily = require('../../backend/localwrite/syncDaily');
const jobs = require('../../backend/worker/jobs');
const { attemptDecision } = require('../../backend/worker/scheduler');

beforeEach(t => {
  core.resetCfgCache();
  t.mock.method(require('../../backend/app/config'), 'load', () => ({
    books: { books: ['A', 'B'].map(key => ({ key, inScope: true, yishui: { proId: key } })) },
  }));
});
afterEach(core.resetCfgCache);

function mockMissing(t, nos, present) {
  const candidates = nos.map(invoice_no => ({ invoice_no }));
  t.mock.method(dbm, 'open', () => ({
    close() {}, exec() {},
    prepare(sql) {
      if (/FROM invoice i/.test(sql)) return {
        all: n => candidates.slice(0, n),
        iterate: () => candidates.values(),
        get: () => ({ n: 2 }),
      };
      return { all: () => present.map(inv_no => ({ inv_no })) };
    },
  }));
}

test('缺明细按票号限量复查，同号只查一次，多行明细与票号分别计数', async t => {
  mockMissing(t, [null, '', '001', '001', '002', '003'], ['001']);
  const adapter = require('../../backend/gateway/adapters/yishui_real');
  const lookup = t.mock.method(adapter, 'rowsByInvoiceNo', async invNo => invNo === '001' ? [
    { invNo, proId: 'A', ysInvoiceId: 'a', invType: 'type1' },
    { invNo, proId: 'B', ysInvoiceId: 'b', invType: 'type2' },
  ] : []);
  const save = t.mock.method(daily._internals, 'upsertYishuiLines', () => ({}));
  const out = await heal.healYishuiLines({ limit: 2 });
  assert.deepEqual(lookup.mock.calls.map(c => c.arguments[0]), ['001', '002']);
  const lines = save.mock.calls[0].arguments[1];
  assert.deepEqual(lines.map(l => [l.book, l.invoiceId, l.invType]), [['A', 'a', 'type1'], ['B', 'b', 'type2']]);
  const { notes, ...counts } = out;
  assert.match(notes[0], /002/);
  assert.deepEqual(counts, { found: 2, fixed: 1, remaining: 1, invNos: ['001', '002'], lines: 2 });
});

test('复查只认实际落到明细表的票号，同号票面增加或消失不能改变修复数', async t => {
  mockMissing(t, ['001'], []);
  t.mock.method(queue, 'ingestLines', async () => { throw new Error('synthetic failure'); });
  const out = await heal.healYishuiLines();
  assert.equal(out.error, 'synthetic failure');
  assert.equal(out.fixed, 0);
  assert.equal(out.remaining, 1);
});

test('仅 NCC 成功时每日同步为 partial，调度器不重试，巡检也不启动无来源的收尾', async t => {
  const run = t.mock.method(tail, 'run', async () => ({ status: 'ok' }));
  t.mock.method(dbm, 'open', () => ({ close() {}, prepare() { return { all: () => [] }; } }));
  t.mock.method(daily, 'daily', async () => ({
    sources: ['oa', 'yishui', 'ncc'], results: { ncc: { count: 2 } },
    errors: ['oa', 'yishui'].map(source => ({ source, code: 'AUTH_EXPIRED', ms: 0 })),
  }));
  const result = await jobs.execute('daily_sync', {});
  assert.equal(result.status, 'partial');
  assert.equal(attemptDecision([result], 0).allow, false);
  const row = { id: 1, status: result.status, detail_json: JSON.stringify(result.detail) };
  t.mock.method(tail, 'reserve', plan => plan({ prepare: () => ({ get: () => row }) }));
  const out = await heal.tailHealth();
  assert.equal(out.ran, false);
  assert.match(out.reason, /NCC/);
  assert.equal(run.mock.callCount(), 0);
});

test('收尾来源只保留明确成功的 OA 与易税，缺失时不能扩为双源', () => {
  assert.deepEqual(tail.tailSources({ oa: { ms: 1 }, ncc: {} }), { oa: {} });
  assert.deepEqual(tail.tailSources({ yishui: {}, oa: null }), { yishui: {} });
  assert.deepEqual(tail.tailSources({ yishui: { ok: false }, oa: { failed: true } }), {});
  assert.deepEqual(tail.tailSources({ yishui: [], oa: true }), {});
  assert.deepEqual(tail.tailSources(null), {});
});

test('只有易税成功时补跑不抓 OA 附件', async t => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  t.mock.method(require('../../backend/localwrite/collect_auto'), 'run', async () => ({}));
  t.mock.method(require('../../backend/localwrite/deduction_auto'), 'run', async () => ({}));
  const grab = t.mock.method(require('../../backend/localwrite/oa_attach_grab'), 'grab', async () => ({}));
  const passenger = t.mock.method(require('../../backend/localwrite/invoice_passenger'), 'run', () => ({}));
  const inspect = t.mock.method(heal, 'run', async () => ({}));
  await tail.runTail({ results: { yishui: {} } });
  assert.equal(grab.mock.callCount(), 0);
  assert.equal(passenger.mock.callCount(), 1);
  assert.equal(inspect.mock.callCount(), 0);
});

test('普通收尾恢复一次上传待办，嵌套补跑或仅 NCC 不重复恢复', () => {
  for (const results of [{ oa: {} }, { yishui: {} }, { oa: {}, yishui: {} }]) {
    assert.deepEqual(tail.tailHealItems(results), ['uploadQueue', 'yishuiLines', 'derivedDrift']);
    assert.deepEqual(tail.tailHealItems(results, { fromSelfHeal: true }), ['yishuiLines', 'derivedDrift']);
  }
  assert.ok(!tail.tailHealItems({ ncc: {} }).includes('uploadQueue'));
});

test('上传队列恢复汇总包含待核对数，不重复计入剩余，也单独提示执行失败', async t => {
  t.mock.method(require('../../backend/gateway/runtime'), 'inTestRunner', () => false);
  t.mock.method(dbm, 'open', () => ({ close() {}, exec() {}, prepare() { return { run() {} }; } }));
  const recover = t.mock.method(queue, 'recover', async () => ({ fixed: 2, remaining: 3, review: 1 }));
  const out = await heal.run({ items: ['uploadQueue'] });
  assert.equal(out.fixed, 2);
  assert.equal(out.remaining, 3);
  assert.equal(out.errorCount, 0);
  assert.match(out.alert.message, /剩余 3 项，其中 1 项需核对/);
  assert.deepEqual(tail.summarize({ selfHeal: out }).selfHeal.uploadQueue, { fixed: 2, remaining: 3, review: 1 });
  recover.mock.mockImplementation(async () => { throw new Error('synthetic queue failure'); });
  const failed = await heal.run({ items: ['uploadQueue'] });
  assert.equal(failed.errorCount, 1);
  assert.match(failed.alert.message, /synthetic queue failure/);
});
