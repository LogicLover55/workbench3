'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('空态主提示和辅助文字分开渲染，紧凑表格保留选择列与可见列跨度', async t => {
  const { createRenderer } = await import('../../frontend/src/vue.js');
  const { default: DataTable } = await import('../../frontend/src/components/DataTable.js');
  const { default: PageState } = await import('../../frontend/src/components/PageState.js');
  globalThis.window = new EventTarget();
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => { delete globalThis.window; delete globalThis.cancelAnimationFrame; });

  function render(component, props) {
    const elements = [];
    const renderer = createRenderer({
      createElement(tag) { const el = { tag }; elements.push(el); return el; },
      patchProp(el, key, prev, value) { el[key] = value; },
      setElementText(el, text) { el.text = text; },
      createText: text => ({ text }), createComment: () => ({}), insert() {}, remove() {},
    });
    const view = renderer.createApp(component, props);
    view.config.compilerOptions.decodeEntities = text => text;
    view.mount({});
    view.unmount();
    return elements;
  }
  const table = render(DataTable, {
    dense: true, selectable: true, emptyText: '未找到记录', emptyHint: '请调整筛选',
    columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B', defaultHidden: true }],
  });
  assert.equal(table.find(e => e.class === 'wb-table-wrap')['data-dense'], '1');
  assert.equal(table.find(e => e.class === 'wb-table-empty').colspan, 2);
  assert.ok(table.some(e => e.tag === 'span' && e.text === '未找到记录'));
  assert.equal(table.find(e => e.class === 'wb-table-empty__hint').text, '请调整筛选');
  const page = render(PageState, { state: 'empty', hint: '请刷新' });
  assert.equal(page.find(e => e.class === 'wb-state')['data-state'], 'empty');
  assert.equal(page.find(e => e.class === 'wb-state__hint').text, '请刷新');
  assert.ok(!render(PageState, {}).some(e => e.class === 'wb-state__hint'));
});
