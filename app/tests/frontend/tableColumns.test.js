'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function fixture(t) {
  const { nextTick, reactive, effectScope } = await import('../../frontend/src/vue.js');
  const { useTableColumns } = await import('../../frontend/src/lib/useTableColumns.js');
  const props = reactive({
    tableId: 'one', rows: [{ n: 2 }, { n: 1 }, { n: null }],
    columns: [{ key: 'n', fields: ['amount'], cls: 'amount' }, { key: 'desc' }],
  });
  const saved = new Map(), events = [];
  const storage = {
    getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key),
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const table = scope.run(() => useTableColumns(props, storage, (...args) => events.push(args)));
  return { table, props, events, nextTick };
}

test('同列不同表的列配置隔离，切换后清除排序，至少留一列', async t => {
  const { table, props, nextTick } = await fixture(t);
  table.toggleCol('desc');
  table.toggleCol('n');
  table.toggleSort('n');
  assert.deepEqual(table.hidden.value, ['desc']);
  assert.deepEqual(table.sorted.value.map(r => r.n), [1, 2, null]);
  props.tableId = 'two';
  await nextTick();
  assert.equal(table.visCols.value.length, 2);
  assert.equal(table.sortKey.value, null);
  table.toggleCol('n');
  props.tableId = 'one';
  await nextTick();
  assert.deepEqual(table.hidden.value, ['desc']);
  table.resetCols();
  assert.equal(table.visCols.value.length, 2);
});

test('服务端排序上报字段及三态，客户端不重排或改变原始行', async t => {
  const { table, props, events } = await fixture(t);
  props.serverSort = true;
  assert.equal(table.sortable(props.columns[1]), false);
  for (const aria of ['ascending', 'descending', 'none']) {
    table.toggleSort('n');
    assert.equal(table.ariaSort(props.columns[0]), aria);
    assert.deepEqual(table.sorted.value.map(r => r.n), [2, 1, null]);
  }
  assert.deepEqual(events, ['asc', 'desc', null].map(dir => ['sort', { key: 'n', fields: ['amount'], dir }]));
});
