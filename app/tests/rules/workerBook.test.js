'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const jobs = require('../../backend/worker/jobs');
const session = require('../../backend/ops/ncc-session');
const { defaultSnapshotBook } = require('../../backend/domain/rules/bookScope');

test('凭证预演按范围、待生成状态和动作同时筛选，已有草稿不入选', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE v3_oa_document (id,doc_no,business_scope,processing_status,next_action)');
  const add = db.prepare('INSERT INTO v3_oa_document VALUES (?,?,?,?,?)');
  add.run(1, 'A', 'local', 'ready', 'build');
  add.run(2, 'B', 'local', 'entered', 'build');
  add.run(3, 'C', 'local', 'ready', 'review');
  add.run(4, 'D', 'outside', 'ready', 'build');
  const status = { inScopeCode: 'local', flow: { voucherAbsent: ['ready', 'build'] } };
  assert.deepEqual(jobs.pendingVoucherDocs(db, { rules: { status } }).map(r => r.id), [1]);
});

const books = { books: [{ key: 'a', inScope: true }, { key: 'b_2', pk: 'pk-b', ncc: { orgPk: 'org-b' }, inScope: true }],
  scope: { defaultBook: 'b_2' } };
test('NCC 快照顺序不影响默认账簿，主体冲突、重复及缺失都拒绝猜测', () => {
  const [first, target] = books.books;
  assert.equal(defaultSnapshotBook(books, books.books), target);
  for (const list of [[first], [target, target], [{ ...target, pk: 'other' }], [{ ...target, ncc: { orgPk: 'other' } }]]) {
    assert.throws(() => defaultSnapshotBook(books, list), /默认账簿/);
  }
});

test('自动刷新和失败记录均指向配置中的默认账簿，未启用时不触发刷新', async t => {
  t.mock.method(session, 'sessionInfo', () => ({ exists: false }));
  const refresh = t.mock.method(session, 'refresh', async () => ({ ok: false }));
  const result = await jobs.execute('ncc_session_keepalive', { books });
  assert.equal(refresh.mock.calls[0].arguments[0].book, 'b_2');
  assert.equal(result.detail.book, 'b_2');
  const empty = await jobs.execute('ncc_session_keepalive', { books: { books: [] } });
  assert.equal(empty.status, 'skipped');
  assert.equal(refresh.mock.callCount(), 1);
});
