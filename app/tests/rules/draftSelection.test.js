'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../../backend/app/config');
const { indexDrafts } = require('../../backend/domain/rules/draftSelection');
const R = load().rules;

test('历史优先级、活动阶段和作废标记均来自配置，绑定按主从单展开', () => {
  const status = {
    draftRank: { first: 1, next: 2, ready: 3, history: 4, void: 0 },
    draftPendingStatuses: ['first', 'next'], draftExportedStatus: 'ready', draftCancelledStatus: 'void',
  };
  const merged = { oa_id: 1, oa_ids: '[1,2,"2",null,0,-1,3.5,"bad"]' };
  const rows = ['history', 'void', 'next', 'first'].map(code => ({ ...merged, status: code }));
  const index = indexDrafts(rows, [merged, { oa_id: 2 }], { status });
  assert.deepEqual([...index.draftByOa.keys()], [1, 2]);
  assert.equal(index.isCancelled(rows[1]), true);
  assert.deepEqual(index.forOa(1), {
    hasDraft: true, draftStatus: 'history', activeDraftStatus: 'next', boundCount: 1,
  });
  assert.equal(index.forOa(2).boundCount, 2);
  const exported = indexDrafts([...rows, { ...merged, status: 'ready' }], [], { status });
  assert.equal(exported.forOa(2).activeDraftStatus, 'ready');
});

test('同级草稿保留输入中第一条，作废仅保留历史，异常仍是活动草稿', () => {
  const cancelled = { oa_id: 1, status: 'cancelled' };
  const exception = { oa_id: 1, status: 'exception' };
  const index = indexDrafts([cancelled, exception], [], R);
  assert.equal(index.draftByOa.get(1), cancelled);
  assert.equal(index.forOa(1).activeDraftStatus, 'exception');
  assert.equal(indexDrafts([exception, cancelled], [], R).draftByOa.get(1), exception);
  assert.equal(indexDrafts([cancelled], [], R).forOa(1).activeDraftStatus, null);
  const first = { oa_id: 1, id: 8, status: 'posted' };
  assert.equal(indexDrafts([first, { ...first, id: 9 }], [], R).draftByOa.get(1), first);
});

test('损坏或非数组的合并字段回退主单，未知草稿不覆盖已知进度', () => {
  const row = { oa_id: 3, oa_ids: '[1,', status: 'confirmed' };
  const unknown = { oa_id: 3, oa_ids: '"12"', status: 'unknown' };
  const index = indexDrafts([unknown, row], [unknown], R);
  assert.deepEqual([...index.draftByOa.keys()], [3]);
  assert.deepEqual(index.forOa(3), {
    hasDraft: true, draftStatus: 'confirmed', activeDraftStatus: 'confirmed', boundCount: 1,
  });
  assert.deepEqual(index.forOa(1), { hasDraft: false, draftStatus: null, activeDraftStatus: null, boundCount: 0 });
});
