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

function mockJobs(t) {
  const state = { daily: null, previous: [] };
  const run = t.mock.method(tail, 'run', async () => ({ status: 'ok' }));
  t.mock.method(dbm, 'open', () => ({
    close() {},
    prepare() { return { get: () => state.daily, all: () => state.previous }; },
  }));
  return { state, run };
}

test('仅 NCC 成功时每日同步为 partial，调度器不重试，巡检也不启动无来源的收尾', async t => {
  const { state, run } = mockJobs(t);
  t.mock.method(daily, 'daily', async () => ({
    sources: ['oa', 'yishui', 'ncc'], results: { ncc: { count: 2 } },
    errors: ['oa', 'yishui'].map(source => ({ source, code: 'AUTH_EXPIRED', ms: 0 })),
  }));
  const result = await jobs.execute('daily_sync', {});
  assert.equal(result.status, 'partial');
  assert.equal(attemptDecision([result], 0).allow, false);
  state.daily = { status: result.status, detail_json: JSON.stringify(result.detail) };
  assert.equal((await heal.tailHealth()).ran, false);
  assert.equal(run.mock.callCount(), 0);
});

test('没有收尾记录时只补跑成功来源，缺少来源或已有收尾失败时保留原行为', async t => {
  const { state, run } = mockJobs(t);
  for (const detail of ['{"results":{"oa":{}}}', '{"results":{"yishui":{}}}', null, '{']) {
    state.daily = { status: 'partial', detail_json: detail };
    assert.equal((await heal.tailHealth()).ran, true);
  }
  state.daily = { status: 'partial', detail_json: '{"results":{"ncc":{}}}' };
  state.previous = [{ status: 'failed' }];
  assert.equal((await heal.tailHealth()).ran, true);
  assert.equal(run.mock.callCount(), 5);
  assert.deepEqual(run.mock.calls.map(call => call.arguments[1]), [{ oa: {} }, { yishui: {} }, undefined, undefined, undefined]);
});

test('只有易税成功时补跑不抓 OA 附件', async t => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  t.mock.method(require('../../backend/localwrite/collect_auto'), 'run', async () => ({}));
  t.mock.method(require('../../backend/localwrite/deduction_auto'), 'run', async () => ({}));
  const grab = t.mock.method(require('../../backend/localwrite/oa_attach_grab'), 'grab', async () => ({}));
  const passenger = t.mock.method(require('../../backend/localwrite/invoice_passenger'), 'run', () => ({}));
  const result = await tail.run(null, { yishui: {} });
  assert.equal(result.status, 'ok');
  assert.equal(grab.mock.callCount(), 0);
  assert.equal(passenger.mock.callCount(), 1);
});
