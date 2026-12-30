'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const core = require('../../backend/localwrite/_core');
const heal = require('../../backend/localwrite/self_heal');
const post = require('../../backend/localwrite/post_sync');
const scheduler = require('../../backend/worker/scheduler');

function fixture(t) {
  assert.ok(process.env.NODE_TEST_CONTEXT, '请用 node --test 运行');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE job_run(id INTEGER PRIMARY KEY AUTOINCREMENT, job_key TEXT NOT NULL, trigger TEXT DEFAULT 'schedule',
    status TEXT NOT NULL, started_at TEXT DEFAULT (datetime('now','localtime')), finished_at TEXT, detail_json TEXT)`);
  core.resetCfgCache();
  t.after(core.resetCfgCache);
  t.mock.method(require('../../backend/app/config'), 'load', () => ({}));
  t.mock.method(require('../../backend/repo/db'), 'open', () => ({
    prepare: db.prepare.bind(db), exec: db.exec.bind(db), close() {},
  }));
  const calls = [];
  const collect = t.mock.method(require('../../backend/localwrite/collect_auto'), 'run', async () => {
    calls.push(db.isTransaction ? 'collect inside transaction' : 'collect');
    return { verified: 1 };
  });
  t.mock.method(require('../../backend/localwrite/deduction_auto'), 'run', async () => { calls.push('deduct'); return {}; });
  t.mock.method(require('../../backend/localwrite/oa_attach_grab'), 'grab', async () => { calls.push('oa'); return { errors: [] }; });
  t.mock.method(require('../../backend/localwrite/post_upload_auto'), 'drain', async () => ({ drained: true }));
  t.mock.method(require('../../backend/localwrite/invoice_passenger'), 'run', () => { calls.push('yishui'); return {}; });
  const insert = (key, status, detail) => db.prepare('INSERT INTO job_run(job_key,status,detail_json) VALUES (?,?,?)')
    .run(key, status, typeof detail === 'string' ? detail : JSON.stringify(detail)).lastInsertRowid;
  const daily = (results, status = 'partial') => insert('daily_sync', status, { results });
  const row = id => db.prepare('SELECT * FROM job_run WHERE id=?').get(id);
  const detail = id => JSON.parse(row(id).detail_json);
  return { db, calls, collect, insert, daily, row, detail };
}

test('同日首轮成功不遮住下一轮启动失败，只恢复最新批次原有的成功来源和限额', async t => {
  const { daily, insert, detail, calls, collect } = fixture(t);
  const first = daily({ oa: {} }, 'ok');
  insert('post_sync', 'ok', { options: { dailyRunId: first, results: { oa: {} } } });
  const second = daily({ yishui: {}, ncc: {} });
  insert('post_sync', 'failed', { executor: null, options: {
    dailyRunId: second, results: { oa: {}, yishui: {} }, collectLimit: 3,
  } });
  insert('post_sync', 'ok', { options: { dailyRunId: null, results: { oa: {} } } });
  const out = await heal.tailHealth();
  assert.equal(out.ran, true);
  assert.equal(out.prevStatus, 'failed');
  assert.equal(detail(out.jobId).options.dailyRunId, second);
  assert.equal(detail(out.jobId).options.fromSelfHeal, true);
  assert.deepEqual(detail(out.jobId).options.results, { yishui: {} });
  assert.equal(collect.mock.calls[0].arguments[0].limit, 3);
  assert.deepEqual(calls, ['collect', 'deduct', 'yishui']);
  assert.equal((await heal.tailHealth()).ran, false);
});

test('并发自愈只占位一次，执行体在提交事务后运行，完成后可查且不会重复执行', async t => {
  const { db, daily, calls, row } = fixture(t);
  daily({ oa: {} });
  const both = await Promise.all([heal.tailHealth(), heal.tailHealth()]);
  assert.equal(both.filter(x => x.ran).length, 1);
  const { jobId } = both.find(x => x.ran);
  assert.equal(row(jobId).status, 'ok');
  assert.ok(row(jobId).finished_at);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM job_run WHERE job_key='post_sync'").get().n, 1);
  assert.equal((await heal.tailHealth()).ran, false);
  assert.notEqual((await post.run(jobId)).status, 'ok');
  assert.deepEqual(calls, ['collect', 'deduct', 'oa']);
});

test('缺失或损坏的来源、无共同来源、已开始后中断和无法确认的旧任务只提示核对', async t => {
  const { insert, daily, calls } = fixture(t);
  for (const detail of [null, '{', {}, { results: { oa: true } }]) {
    insert('daily_sync', 'partial', detail);
    assert.equal((await heal.tailHealth()).review, true);
  }
  const mismatch = daily({ yishui: {} });
  insert('post_sync', 'failed', { executor: null, options: { dailyRunId: mismatch, results: { oa: {} } } });
  assert.equal((await heal.tailHealth()).review, true);
  const interrupted = daily({ oa: {} });
  insert('post_sync', 'failed', { executor: { pid: 1 }, options: { dailyRunId: interrupted, results: { oa: {} } } });
  assert.equal((await heal.tailHealth()).review, true);
  daily({ yishui: {} });
  insert('post_sync', 'failed', {});
  const pending = await heal.tailHealth();
  assert.equal(pending.review, true);
  assert.match(heal.alertOf({ items: { tail: pending } }).message, /核对/);
  assert.deepEqual(calls, []);
});

test('后台执行器拒绝空编号、无效任务、损坏的来源和重复领取', async t => {
  const { daily, insert, calls, row } = fixture(t);
  const wrong = daily({ oa: {} }, 'running');
  const bad = insert('post_sync', 'running', '{');
  const active = insert('post_sync', 'running', { executor: { pid: process.pid }, options: { results: { oa: {} } } });
  for (const id of [null, wrong, bad, active, 999]) assert.notEqual((await post.run(id)).status, 'ok');
  assert.equal(row(active).status, 'running');
  assert.equal(row(wrong).status, 'running');
  assert.deepEqual(calls, []);
});

test('调度器重启保留独立收尾占位，仍存活的执行器即使超过时间也不被抢占', async t => {
  const { db, daily, insert, calls, row } = fixture(t);
  const id = daily({ yishui: {} });
  const active = insert('post_sync', 'running', { executor: { pid: process.pid }, options: { dailyRunId: id, results: { yishui: {} } } });
  db.prepare("UPDATE job_run SET started_at=datetime('now','localtime','-1 day') WHERE id=?").run(active);
  const other = insert('another_job', 'running', {});
  scheduler.cleanupOrphans({});
  assert.equal(row(other).status, 'failed');
  assert.equal(row(active).status, 'running');
  assert.equal((await heal.tailHealth()).ran, false);
  assert.equal(row(active).status, 'running');
  assert.deepEqual(calls, []);
});
