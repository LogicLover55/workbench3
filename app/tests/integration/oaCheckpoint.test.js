'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { validateSnapshot, sinceDate } = require('../../backend/localwrite/oa_checkpoint');
const snapshot = { rows: [{ mydoc: 'one', fdId: 'sample' }] };
const snapshotId = validateSnapshot(snapshot);
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE fetch_run(id INTEGER PRIMARY KEY, source_system, fetch_type, started_at, status, detail_json)');
  const insert = db.prepare("INSERT INTO fetch_run(source_system,fetch_type,started_at,status,detail_json) VALUES('oa','done_list',?,?,?)");
  const add = (day, mode, status = 'ok') => insert.run('2026-01-' + day + ' 12:00:00', status, JSON.stringify({ mode, snapshotId }));
  const read = (snap = snapshot, date = 15) => sinceDate(db, snap, 7, new Date(2026, 0, date, 12).getTime());
  return { add, read, db };
}
test('只刷新首屏不能移动水位，也不能延长全量兜底周期', t => {
  const { add, read } = fixture(t);
  assert.equal(read(), null);
  add(10, 'full');
  add(13, 'incremental');
  assert.equal(read(), '2026-01-08');
  add(14, 'since');
  add(15, 'incremental');
  assert.equal(read(), '2026-01-12');
  assert.equal(read(snapshot, 18), null);
  assert.equal(read({ rows: [{ fdId: 'overwritten' }] }), null);
});
test('失败、未提交、旧记录或只有首屏时回退全量', t => {
  const { add, read, db } = fixture(t);
  add(10, 'incremental');
  assert.equal(read(), null);
  add(11, 'full');
  db.exec('BEGIN');
  add(12, 'since');
  db.exec('ROLLBACK');
  assert.equal(read(), '2026-01-09');
  for (const status of ['running', 'failed', 'aborted']) {
    add(12, 'since', status);
    assert.equal(read(), null);
    add(12, 'full');
  }
  add(14, undefined);
  assert.equal(read(), null);
  db.exec("UPDATE fetch_run SET detail_json='{'");
  assert.equal(read(), null);
});
test('OA 增量合并保留旧流程、拒绝重复页和无标识行，跨清单允许相同流程', () => {
  const item = snapshot.rows[0];
  assert.throws(() => validateSnapshot({ rows: [{ fdId: 'new' }] }, snapshot, true), /原有/);
  assert.throws(() => validateSnapshot({ rows: [item, { ...item }] }), /重复/);
  assert.throws(() => validateSnapshot({ rows: [{ fdId: ' ' }] }), /fdId/);
  const combined = { rows: [item, { ...item, mydoc: 'two' }, { fdId: 'new' }] };
  assert.equal(validateSnapshot(combined, snapshot, true).length, 64);
});
