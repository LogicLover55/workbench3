'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { contextBook, snapshotBook } = require('../../backend/domain/rules/bookScope');
const config = require('../../backend/app/queries/support/config');
const refs = require('../../backend/app/queries/services/refService');
const health = require('../../backend/app/queries/services/auxHealthService');
const session = require('../../backend/app/queries/services/nccSessionService');
const loan = require('../../backend/localwrite/oa_loan');
const receipt = require('../../backend/localwrite/oa_receipt');

const registry = { scope: { defaultBook: 'b_2' }, books: [
  { key: 'a', inScope: true, pk: 'one', label: 'A' },
  { key: 'b_2', inScope: true, pk: 'two', label: 'B', ncc: { orgPk: 'org-b' } },
  { key: 'off', inScope: false, pk: 'three' },
] };

test('余额快照核对启用范围、唯一账簿、PK 与组织，兼容明确指定的账簿名或 PK', () => {
  const [a, b] = registry.books;
  assert.equal(snapshotBook(registry, [a, b]), b);
  for (const arg of ['a', 'A', 'one']) assert.equal(snapshotBook(registry, [b, a], arg), a);
  for (const arg of ['off', 'three', 'unknown']) assert.throws(() => snapshotBook(registry, registry.books, arg));
  for (const bad of [[a], [b, b], [{ ...b, archived: true }], [{ ...b, pk: a.pk }], [{ ...b, ncc: { orgPk: 'wrong' } }]]) {
    assert.throws(() => snapshotBook(registry, bad, b.key), /指定账簿/);
  }
  assert.equal(contextBook({ ...registry, scope: { defaultBook: 'off' } }), null);
  assert.equal(contextBook({ books: registry.books }), a.key);
});

for (const [name, service] of [['借款', loan], ['收款', receipt]]) {
  test(name + '表单使用查询账簿或配置默认值，未启用或缺少表单配置不可换用其他账簿', () => {
    const { resolveBook } = service._internals;
    const rule = { books: { a: {}, b_2: {}, off: {} } };
    assert.equal(resolveBook(undefined, rule, registry), 'b_2');
    assert.equal(resolveBook(' a ', rule, registry), 'a');
    for (const arg of ['off', 'unknown', 'constructor', ['a']]) {
      assert.throws(() => resolveBook(arg, rule, registry), { code: 'BAD_INPUT' });
    }
    assert.throws(() => resolveBook('', { books: { a: {} } }, registry), { code: 'BAD_INPUT' });
    assert.throws(() => resolveBook('a', {}, registry), { code: 'BAD_INPUT' });
  });
}

test('辅助档案按行用账簿，只有未指定的手工查询采用默认值，越界行不发起查询', t => {
  t.mock.method(config, 'booksConfig', () => registry);
  const project = t.mock.method(refs, 'projectNameOf', () => null);
  const resolve = t.mock.method(refs, 'auxResolve', () => ({ payload: { m_checkvaluename: 'X' } }));
  const item = { kind: 'person', name: 'X' };
  const result = health.scan({ names: [item, { ...item, book: 'a' }, { ...item, book: 'off' }] });
  assert.equal(result.summary.unknown, 1);
  assert.deepEqual(resolve.mock.calls.map(c => c.arguments[0]), ['b_2', 'a']);
  assert.deepEqual(project.mock.calls.map(c => c.arguments[0]), ['b_2', 'a']);
  assert.throws(() => health.scan({ book: 'off', names: [item] }), { code: 'PARAM_INVALID' });
  assert.equal(health.scan({ book: 'a', names: [{ ...item, book: 'b_2' }] }).summary.unknown, 1);
  assert.equal(resolve.mock.callCount(), 2);
});

test('会话只使用启用账簿登记的 PK，缺失时跳过刷新', t => {
  const fs = require('../../backend/app/queries/support/fs');
  t.mock.method(fs, 'readFileSync', () => '{}');
  const script = t.mock.method(fs, 'existsSync', () => false);
  t.mock.method(config, 'booksConfig', () => ({ ...registry, books: [...registry.books, { key: 'empty', inScope: true }] }));
  assert.equal(session.pkOf(), 'two');
  assert.equal(session.pkOf('a'), 'one');
  for (const book of ['off', 'unknown', 'empty']) {
    assert.equal(session.pkOf(book), '');
    assert.equal(session.refresh({ book }).ok, false);
  }
  assert.equal(script.mock.callCount(), 0);
});
