'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { ensureJobRunStatuses } = require('../../backend/repo/db');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE job_run(id INTEGER PRIMARY KEY AUTOINCREMENT, job_key TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'schedule', " +
    "status TEXT CHECK(status IN ('running','ok','failed','skipped')), started_at TEXT, finished_at TEXT, detail_json TEXT)");
  db.exec("INSERT INTO job_run (job_key,status,started_at) VALUES ('daily_sync','ok','2000-01-01'),('daily_sync','ok','2000-01-02')");
  db.exec('DELETE FROM job_run WHERE id=2');
  db.exec('CREATE INDEX by_status ON job_run(status)');
  db.exec('CREATE VIEW v3_job_run AS SELECT id,status FROM job_run');
  db.exec('CREATE TABLE history(id INTEGER)');
  db.exec('CREATE TRIGGER record_job AFTER INSERT ON job_run BEGIN INSERT INTO history VALUES (NEW.id); END');
  return db;
}

test('旧版任务表可重复升级，保留旧行、序列、视图、索引和触发器', t => {
  const db = fixture(t);
  const insert = status => db.prepare("INSERT INTO job_run(job_key,status,started_at) VALUES ('daily_sync',?,'2000-01-03')").run(status);
  assert.throws(() => insert('partial'), /CHECK/);
  ensureJobRunStatuses(db);
  ensureJobRunStatuses(db);
  assert.equal(insert('partial').lastInsertRowid, 3);
  assert.equal(insert('blocked').lastInsertRowid, 4);
  assert.throws(() => insert('unknown'), /CHECK/);
  assert.deepEqual(db.prepare('SELECT * FROM v3_job_run ORDER BY id').all().map(r => [r.id, r.status]),
    [[1, 'ok'], [3, 'partial'], [4, 'blocked']]);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='by_status'").get());
  assert.deepEqual(db.prepare('SELECT id FROM history ORDER BY id').all().map(r => r.id), [3, 4]);
});

test('旧表有未登记列时拒绝丢列重建，不改变原表和连接外键设置', t => {
  const db = fixture(t);
  db.exec("PRAGMA foreign_keys=OFF; ALTER TABLE job_run ADD COLUMN custom TEXT DEFAULT 'keep'");
  assert.throws(() => ensureJobRunStatuses(db), /custom/);
  assert.equal(db.prepare('SELECT custom FROM job_run').get().custom, 'keep');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 0);
});
