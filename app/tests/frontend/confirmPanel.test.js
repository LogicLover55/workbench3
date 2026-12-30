'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// 使用仓库自带的 Vue 和真实组件。内存宿主只收集元素、属性和事件，不需要浏览器或业务服务。
for (const name of ['ConfirmPanel', 'BatchConfirm']) for (const busy of [false, true]) {
  test(`${name} 独占 Esc，${busy ? '执行中禁止取消和重复确认' : '空闲时只发无参数事件'}`, async t => {
    const { createRenderer } = await import('../../frontend/src/vue.js');
    const { default: Panel } = await import(`../../frontend/src/components/${name}.js`);
    const { app } = await import('../../frontend/src/stores/app.js');
    const { labels, health } = app;

    const elements = [], events = [];
    const renderer = createRenderer({
      createElement(tag) { const el = { tag }; elements.push(el); return el; },
      patchProp(el, key, prev, value) { el[key] = value; },
      createComment: () => ({}), createText: () => ({}),
      insert() {}, remove() {}, setElementText() {},
    });
    const panel = renderer.createApp(Panel, {
      ...(name === 'ConfirmPanel' ? { open: true } : {}), title: '测试', actionLabel: '提交', busy,
      onCancel: (...args) => events.push(['cancel', ...args]),
      onConfirm: (...args) => events.push(['confirm', ...args]),
    });
    panel.config.compilerOptions.decodeEntities = text => text; // Node 没有 document
    t.after(() => { panel.unmount(); Object.assign(app, { labels, health }); });
    app.labels = { ui: { readOnly: false } };
    app.health = { externalWrite: { enabled: true } };
    panel.mount({});

    const dialog = elements.find(el => el.role === 'alertdialog');
    const [cancel, submit] = elements.filter(el => el.tag === 'button');
    dialog.onKeydown({ key: 'Escape', stopPropagation() { events.push('stop'); }, preventDefault() {} });
    assert.deepEqual(events, busy ? ['stop'] : ['stop', ['cancel']]);
    assert.equal(!!cancel.disabled, busy);
    assert.equal(!!submit.disabled, busy);
    events.length = 0;
    submit.onClick({ type: 'click' });
    assert.deepEqual(events, busy ? [] : [['confirm']]);
    if (name === 'BatchConfirm') {
      const mask = elements.find(el => el.class === 'wb-ep-mask');
      events.length = 0;
      mask.onClick({ target: dialog, currentTarget: mask });
      assert.deepEqual(events, []);
      mask.onClick({ target: mask, currentTarget: mask });
      assert.deepEqual(events, busy ? [] : [['cancel']]);
    }
  });
}
