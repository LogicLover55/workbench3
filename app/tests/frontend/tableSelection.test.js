'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function fixture(t, onSelection) {
  const { computed, reactive, nextTick, effectScope } = await import('../../frontend/src/vue.js');
  const { useTableSelection } = await import('../../frontend/src/lib/useTableSelection.js');
  const props = reactive({
    tableId: 'first', selectable: true, rowSelectable: row => row.allowed, limit: 2,
    rows: [{ id: 'a', allowed: true }, { id: 'b', allowed: true }],
  });
  const rows = computed(() => props.rows);
  const keys = computed(() => props.rows.map(r => r.id));
  const shown = computed(() => props.rows.slice(0, props.limit));
  const events = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const selection = scope.run(() => useTableSelection(props, rows, keys, shown, (event, data) => {
    assert.equal(event, 'selection');
    events.push(data.map(r => r.id));
    if (onSelection) onSelection(props, events.length);
  }));
  return { props, selection, events, nextTick };
}

test('同键刷新后移除不可选行，批量操作拿到更新后的行对象', async t => {
  const { props, selection, events, nextTick } = await fixture(t);
  selection.toggleAll();
  props.rows = [{ id: 'b', allowed: true }, { id: 'a', allowed: false }];
  await nextTick();
  assert.deepEqual(events, [['a', 'b'], ['b']]);
  assert.deepEqual(selection.selected.value, ['b']);
  assert.equal(selection.selectedRows.value[0], props.rows[0]);
  assert.equal(selection.isSel(1), false);
  selection.toggleSel(1);
  assert.equal(events.length, 2);
  props.rows[0].allowed = false;
  await nextTick();
  assert.deepEqual(events.at(-1), []);
  assert.equal(selection.allChecked.value, false);
});

test('全选只影响当前显示的行，缩短显示范围保留仍有资格的选择，切表清空', async t => {
  const { props, selection, events, nextTick } = await fixture(t);
  selection.toggleAll();
  props.limit = 1;
  selection.toggleAll();
  assert.deepEqual(events.at(-1), ['b']);
  props.rows = props.rows.slice();
  await nextTick();
  assert.deepEqual(events.at(-1), ['b']);
  props.tableId = 'second';
  await nextTick();
  assert.deepEqual(events.at(-1), []);
});

test('父组件重建数组不循环通知，替换同键行对象时仍通知一次', async t => {
  const { props, selection, events, nextTick } = await fixture(t, (p, count) => {
    if (count < 5) p.rows = p.rows.slice(); // 限制回调次数，防止回归时卡住测试
  });
  selection.toggleSel(0);
  await nextTick();
  assert.equal(events.length, 1);
  props.rows = [{ id: 'a', allowed: true, amount: 2 }];
  await nextTick();
  assert.equal(events.length, 2);
  assert.equal(selection.selectedRows.value[0].amount, 2);
});
