'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const dbm = require('../../backend/repo/db');
const retry = require('../../backend/worker/jobRetry');
const scheduler = require('../../backend/worker/scheduler');

function fixture(t, constraint = '') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE job_run(id INTEGER PRIMARY KEY, job_key TEXT, status TEXT ${constraint},
      trigger TEXT DEFAULT 'manual', started_at TEXT DEFAULT (datetime('now','localtime')), finished_at TEXT, detail_json TEXT);
    CREATE TABLE job_def(job_key TEXT PRIMARY KEY, last_run_at TEXT, last_status TEXT);
    INSERT INTO job_def(job_key) VALUES ('daily_sync');
    CREATE TABLE changes(id INTEGER);
    CREATE TRIGGER log_update AFTER UPDATE ON job_run BEGIN INSERT INTO changes VALUES(NEW.id); END;
  `);
  t.mock.method(dbm, 'open', () => ({ prepare: db.prepare.bind(db), close() {} }));
  function start() {
    const id = db.prepare("INSERT INTO job_run(job_key,status) VALUES('daily_sync','running')").run().lastInsertRowid;
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const pending = retry.settleJob(child, {}, 'daily_sync', id);
    const read = () => db.prepare('SELECT * FROM job_run WHERE id=?').get(id);
    async function complete(result) {
      child.stdout.write(JSON.stringify(result) + '\n');
      child.emit('close', 0);
      return pending;
    }
    return { id, child, pending, read, complete };
  }
  return { db, start };
}

test('子进程依次发送 error 和 close 时仅结算一次，后续回调不能覆盖失败', async t => {
  const { db, start } = fixture(t);
  const { child, pending, read } = start();
  child.emit('error', new Error('synthetic child error'));
  child.emit('close', 0);
  const out = await pending;
  assert.equal(out.status, 'failed');
  assert.equal(read().status, 'failed');
  assert.match(JSON.parse(read().detail_json).reason, /synthetic child error/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM changes').get().n, 1);
});

test('结果本身超长仍保留成功来源及失败标记，close 后的 error 不再改写', async t => {
  const { db, start } = fixture(t);
  const { child, read, complete } = start();
  const out = await complete({ status: 'partial', detail: { results: {
    oa: { ms: 10, payload: 'x'.repeat(61000) }, yishui: { ok: false }, ncc: null,
  } } });
  child.emit('error', new Error('late event'));
  assert.equal(out.status, 'partial');
  assert.deepEqual(JSON.parse(read().detail_json).results, { oa: { ms: 10 }, yishui: { ok: false }, ncc: null });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM changes').get().n, 1);
});

test('超长前置日志和详情仍能读取末行状态，存储有效 JSON 并保留成功来源', async t => {
  const { start } = fixture(t);
  for (const status of ['partial', 'blocked']) {
    const { child, read, complete } = start();
    child.stdout.write('x'.repeat(530000) + '\n');
    const results = status === 'partial' ? { yishui: { count: 2 } } : {};
    const out = await complete({ status, detail: { samples: '样'.repeat(61000), results, blocked: status === 'blocked' } });
    const row = read();
    assert.equal(out.status, status);
    assert.equal(row.status, status);
    assert.ok(Buffer.byteLength(row.detail_json) <= 60000);
    const saved = JSON.parse(row.detail_json);
    assert.equal(saved.truncated, true);
    assert.deepEqual(saved.results, results);
    assert.equal(saved.blocked, status === 'blocked');
  }
});

test('旧表只对确实不支持的新状态保留真实结论并报告迁移，当天不会被再次调度', async t => {
  const { db, start } = fixture(t, "CHECK (status IN ('running', 'ok', 'failed', 'skipped'))");
  for (const status of ['partial', 'blocked']) {
    const { read, complete } = start();
    const results = status === 'partial' ? { oa: {} } : {};
    const out = await complete({ status, detail: { results } });
    const row = read();
    const saved = JSON.parse(row.detail_json);
    assert.equal(out.status, status);
    assert.match(out.warn, /迁移/);
    assert.equal(row.status, 'skipped');
    assert.equal(saved.actualStatus, status);
    assert.equal(saved.migrationRequired, true);
    assert.deepEqual(saved.results, results);
    assert.equal(db.prepare('SELECT last_status FROM job_def').get().last_status, status);
    assert.equal(scheduler.attemptDecision([row], Date.now()).allow, false);
    assert.equal(scheduler.scheduleSuppressed({}, 'daily_sync', new Date()), true);
  }
});

test('无关 CHECK 不可冒充旧版状态限制，回调写库失败仍返回真实同步状态', async t => {
  const { start } = fixture(t, "CHECK(status <> 'partial')");
  const { read, complete } = start();
  const out = await complete({ status: 'partial', detail: { results: { oa: {} } } });
  assert.equal(out.status, 'partial');
  assert.match(out.warn, /job_run/);
  assert.ok(!out.detail.migrationRequired);
  assert.equal(read().status, 'running');
});

test('任务定义更新失败不覆盖已记录的实际结果，普通 skipped 仍延续常规定时调度', async t => {
  const { db, start } = fixture(t);
  db.exec('DROP TABLE job_def');
  const { read, complete } = start();
  const out = await complete({ status: 'blocked', detail: { blocked: true } });
  assert.equal(read().status, 'blocked');
  assert.equal(out.status, 'blocked');
  assert.match(out.warn, /job_def/);
  await start().complete({ status: 'skipped' });
  assert.equal(scheduler.scheduleSuppressed({}, 'daily_sync', new Date()), false);
});

test('测试上下文禁止从手动重试或调度入口启动真实进程', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.throws(() => retry.retryJob('daily_sync', {}), { code: 'EXTERNAL_DENIED' });
  await assert.rejects(retry.runJobProcess({}, 'daily_sync', 1), { code: 'EXTERNAL_DENIED' });
});
