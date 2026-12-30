'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('同一批次动作重开不串金额，预演完成前不能提交，确认连点只写一次', async t => {
  const { createRenderer } = await import('../../frontend/src/vue.js');
  const { definePage } = await import('../../frontend/src/pages/_page.js');
  const { app } = await import('../../frontend/src/stores/app.js');
  const { configure } = await import('../../frontend/src/api/http.js');
  const requests = [];
  configure({ token: 'test', fetchImpl: (_url, init) => {
    const request = Promise.withResolvers();
    requests.push({ ...request, body: JSON.parse(init.body) });
    return request.promise;
  } });
  const { labels, health } = app;
  app.labels = { ui: { readOnly: false } };
  app.health = { externalWrite: { enabled: true } };
  globalThis.window = new EventTarget();
  t.mock.method(globalThis, 'setTimeout', () => 0); // 不等待提示条淡出
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
  const page = renderer.createApp({ ...definePage({ name: 'test', period: false }), render: () => null });
  t.after(() => {
    page.unmount();
    delete globalThis.window;
    configure({ token: null, fetchImpl: null });
    Object.assign(app, { labels, health });
  });
  const vm = page.mount({});
  const old = vm.askWrite('transfer.batch', [{ id: 1 }]);
  vm.confirm.open = false;
  const fresh = vm.askWrite('transfer.batch', [{ id: 2 }]);
  await vm.doConfirm();
  assert.equal(requests.length, 2);
  assert.equal(vm.confirm.open, true);
  requests[1].resolve(Response.json({ totalText: '2.00' }));
  await fresh;
  requests[0].resolve(Response.json({ totalText: '1.00' }));
  await old;
  assert.equal(vm.confirm.totalText, '2.00');
  vm.confirm.text = '2.00';
  const write = vm.doConfirm();
  await vm.doConfirm();
  await vm.askWrite('transfer.batch', [{ id: 3 }]);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].body.ids, ['2']);
  assert.equal(requests[2].body.confirm, '2.00');
  assert.equal(requests[2].body.apply, true);
  requests[2].resolve(Response.json({ count: 1 }));
  await write;
  assert.equal(vm.confirm.open, false);
  assert.equal(vm.confirm.busy, false);
});
