'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const queue = require('../../backend/localwrite/post_upload_auto');
const collect = require('../../backend/localwrite/collect_auto');
const postSync = require('../../backend/localwrite/post_sync');
const { enqueueForTest, setOneRoundForTest, resetForTest } = queue._internal;

afterEach(resetForTest);

test('易税回读不以同票唯一的其他源行代替指定行，项目或票号改变要停下', () => {
  const { readbackRow } = require('../../backend/gateway/adapters/yishui_real');
  const q = { invNo: 'mock', proId: 'P', ysInvoiceId: 'source' };
  const row = { invoiceNumber: 'mock', invoiceId: 'source', id: 'unrelated', proId: 'P' };
  const other = { ...row, invoiceId: 'other' };
  assert.equal(readbackRow([other], q), null);
  assert.equal(readbackRow([other, row], q), row);
  assert.throws(() => readbackRow([row, row], q), /匹配多行/);
  assert.throws(() => readbackRow([{ ...row, invoiceNumber: 'other' }], q), /票号/);
  assert.throws(() => readbackRow([{ ...row, proId: 'Q' }], q), /项目/);
});

test('采集写前、写后和结果未知回读共用已采集配置，空响应不能判断未写入', () => {
  const action = require('../../backend/gateway/catalog').get('yishui', 'collect');
  const env = { cfg: { rules: { yishuiStatus: {
    collected: ['custom'], codes: { start: { stage: 'saved' } },
  } } } };
  const rb = { operateStatus: 'custom' };
  assert.equal(action.preDecide({}, rb, env).decision, 'noop');
  assert.equal(action.verify({}, {}, rb, env).ok, true);
  assert.equal(action.resolve({}, {}, rb, env).state, 'written');
  assert.equal(action.preDecide({}, { operateStatus: 'unknown' }, env).decision, 'block');
  assert.equal(action.resolve({}, {}, null, env).state, 'ambiguous');
  assert.equal(action.resolve({}, {}, { operateStatus: 'start' }, env).state, 'absent');
});

function mockCollect(t) {
  const core = require('../../backend/localwrite/_core');
  const rt = require('../../backend/gateway/runtime');
  const adapter = require('../../backend/gateway/adapters/yishui_real');
  const state = {
    updates: [], sent: [], list: [], goods: [], response: { status: 'verified' },
    books: [{ key: 'test', inScope: true, yishui: { proId: 'P', deptId: 'D' } }],
  };
  core.resetCfgCache();
  t.after(core.resetCfgCache);
  t.mock.method(require('../../backend/app/config'), 'load', () => ({
    books: { books: state.books },
    rules: { status: { inScopeCode: 'in_scope' }, yishuiStatus: require('../../config/rules/yishui-status.json') },
  }));
  t.mock.method(require('../../backend/repo/db'), 'open', () => ({
    close() {}, exec() {},
    prepare(sql) {
      return {
        get: () => undefined,
        all: () => [{ id: 1, invNo: 'mock', project: 'test' }],
        run(...args) { if (/UPDATE\s+invoice\s+SET/i.test(sql)) state.updates.push(args[0]); },
      };
    },
  }));
  t.mock.method(adapter, 'rowsByInvoiceNo', async () => {
    if (state.lookupError) throw state.lookupError;
    return state.list;
  });
  t.mock.method(adapter, 'lookupByInvoiceNo', async () => ({ rows: state.goods }));
  t.mock.method(rt, 'ensureLocal', () => {});
  t.mock.method(rt, 'isLive', () => true);
  t.mock.method(rt, 'submit', async (_target, _action, payload) => {
    state.sent.push(payload);
    return state.response;
  });
  return state;
}

test('采集幂等冲突只有已核实成功才能回写，阻断或结果未知不得标成已采集', async t => {
  const mock = mockCollect(t);
  mock.list = [{ invNo: 'mock', ysInvoiceId: 'row', operateStatus: '01' }];
  for (const [code, status, success] of [
    ['IN_FLIGHT', 'blocked', false],
    ['WRITE_UNKNOWN_PENDING', 'blocked', false],
    ['DUPLICATE_VERIFIED', 'verified', true],
    [null, 'noop', true],
  ]) {
    mock.response = { code, status, ok: success, idempotent: !!code, sent: false };
    mock.updates = [];
    const out = await collect.run({ invNos: ['mock'], proId: 'P' });
    assert.equal(out.verified, Number(success), code);
    assert.equal(out.failed, Number(!success), code);
    assert.equal(mock.updates.length, Number(success), code);
  }
});

test('上传直通缺目标、无白名单映射、部门冲突或项目映射多义时跳过，不猜项目', async t => {
  const mock = mockCollect(t);
  mock.list = [{ invNo: 'mock', ysInvoiceId: 'saved', operateStatus: '01' }];
  async function expectSkipped(opt) {
    const out = await collect.run({ invNos: ['mock'], ...opt });
    assert.equal(out.skipped, 1);
    assert.equal(out.items[0].result, 'skipped');
    assert.ok(out.items[0].reason);
  }
  await expectSkipped({});
  await expectSkipped({ proId: 'unknown' });
  await expectSkipped({ proId: 'P', deptId: 'other' });
  mock.books.push({ ...mock.books[0], key: 'other' });
  await expectSkipped({ proId: 'P' });
  assert.deepEqual(mock.sent, []);
  assert.deepEqual(mock.updates, []);
});

test('易税查询异常计入失败并保留原因，收尾摘要能区分查询失败与跳过', async t => {
  const mock = mockCollect(t);
  mock.lookupError = new Error('synthetic lookup failure');
  const out = await collect.run();
  assert.equal(out.items[0].result, 'probe-failed');
  assert.match(out.items[0].reason, /synthetic lookup failure/);
  assert.equal(postSync.summarize({ collectAuto: out }).collect.failed, 1);
  assert.equal(out.skipped, 0);
  assert.match(out.note, /失败 1/);
  assert.deepEqual(mock.sent, []);
  assert.deepEqual(mock.updates, []);
});

for (const source of ['list', 'goods']) {
  const row = (id, project, operateStatus = '05', no = 'mock') => source === 'list'
    ? { invNo: no, ysInvoiceId: id, proId: project, operateStatus }
    : { invoiceNumber: no, invoiceId: id, invoiceProjectId: project, operateStatus };

  test(source + ' 同号跨项目只选目标行，已采集不重发，未采集提交正确的源行', async t => {
    const mock = mockCollect(t);
    mock[source] = [row('Q-ROW', 'Q'), row('P-ROW', 'P')];
    await collect.run({ invNos: ['mock'], proId: 'P' });
    assert.deepEqual(mock.updates, ['P-ROW']);
    assert.equal(mock.sent.length, 0);
    mock[source] = [row('Q-ROW', 'Q', '01'), row('P-SAVED', 'P', '01')];
    await collect.run();
    assert.deepEqual(mock.sent.map(p => [p.ysInvoiceId, p.proId]), [['P-SAVED', 'P']]);
    assert.deepEqual(mock.updates, ['P-ROW', 'P-SAVED']);
  });

  test(source + ' 唯一未归项目且未采集的行可以采集，预演不写入', async t => {
    const mock = mockCollect(t);
    mock[source] = [row('saved', source === 'list' ? null : -1, '01')];
    await collect.run({ dryRun: true });
    assert.deepEqual(mock.sent, []);
    assert.deepEqual(mock.updates, []);
    await collect.run();
    assert.deepEqual(mock.sent.map(p => [p.ysInvoiceId, p.proId]), [['saved', 'P']]);
    assert.deepEqual(mock.updates, ['saved']);
  });

  test(source + ' 目标冲突、多义、票号模糊命中或未归属的已采集行禁止提交和回写', async t => {
    const mock = mockCollect(t);
    for (const rows of [
      [row('other', 'Q')], [row('other', 'Q', '01')], [row('unknown', null)],
      [row('a', 'P'), row('b', 'P')], [row('a', null, '01'), row('b', null, '01')],
      [row('a', 'Q'), row('b', null, '01')], [row('a', 'Q'), row('a', 'P')],
      [row('a', 'P'), row('a', 'P', '01')],
      [{ ...row('a', 'P'), proId: 'Q', invoiceProjectId: 'P' }],
      [row('a', 'P', '01', 'mock-extra')], [row('a', null, null)],
    ]) {
      mock[source] = rows;
      const out = await collect.run({ invNos: ['mock'], proId: 'P' });
      assert.deepEqual(mock.sent, []);
      assert.deepEqual(mock.updates, []);
      assert.equal(out.items[0].result, 'skipped');
      assert.equal(postSync.summarize({ collectAuto: out }).collect.skipped, 1);
      assert.equal(out.failed, 0);
      assert.ok(out.items[0].reason);
    }
  });
}

test('同一项目合并去重，前一组抛错不吞掉后一组，排空和成功分别报告', async () => {
  const calls = [];
  setOneRoundForTest(async ({ proId, invNos }) => {
    calls.push([proId, invNos]);
    if (proId === 'A') throw new Error('synthetic failure');
  });
  enqueueForTest({ proId: 'A' }, ['a']);
  enqueueForTest({ proId: 'B' }, ['b']);
  enqueueForTest({ proId: 'B' }, ['b', 'c']);
  const out = await queue.drain();
  assert.deepEqual(calls, [['A', ['a']], ['B', ['b', 'c']]]);
  assert.equal(out.drained, true);
  assert.equal(out.errorGroups, 1);
  assert.ok(!(await queue.drain()).errorGroups);
});

test('连续追加超过等待上限不能假报排空，后续仍可等待剩余批次', async () => {
  let calls = 0;
  setOneRoundForTest(async () => {
    if (++calls < 1010) enqueueForTest({}, [calls]);
  });
  enqueueForTest({}, ['start']);
  const first = await queue.drain();
  assert.equal((await queue.drain()).drained, true);
  assert.equal(calls, 1010);
  assert.equal(first.drained, false);
});

test('附件已入队后抓取抛错，收尾仍等待已入队任务并保留两个阶段的诊断', async t => {
  assert.ok(process.env.NODE_TEST_CONTEXT, '请使用 node --test 运行');
  t.mock.method(collect, 'run', async () => ({}));
  t.mock.method(require('../../backend/localwrite/deduction_auto'), 'run', async () => ({}));
  t.mock.method(require('../../backend/localwrite/oa_attach_grab'), 'grab', async () => {
    enqueueForTest({}, ['mock']);
    throw new Error('synthetic finalization error');
  });
  let finished = false;
  setOneRoundForTest(async () => {
    await new Promise(resolve => setImmediate(resolve));
    finished = true;
    return { errors: ['synthetic batch error'] };
  });
  const result = await postSync.runTail({ results: { oa: {} } });
  assert.equal(finished, true);
  assert.match(result.attachGrabNote, /synthetic finalization error/);
  assert.equal(result.uploadAuto.drained, true);
  assert.equal(result.uploadAuto.errorGroups, 1);
  assert.ok(result.uploadAutoNote);
  assert.ok(postSync.summarize(result).notes.includes(result.uploadAutoNote));
});
