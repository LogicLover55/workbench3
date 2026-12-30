'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('切到同列分页表时，首个请求携带新表的分页和排序', async t => {
  const { createRenderer, nextTick } = await import('../../frontend/src/vue.js');
  const { definePage } = await import('../../frontend/src/pages/_page.js');
  const { app } = await import('../../frontend/src/stores/app.js');
  const calls = [];
  const tabs = ['first', 'second'].map(key => ({
    key, paged: true, load: async (_ctx, params) => { calls.push({ key, params }); return { rows: [] }; },
  }));
  const { booted } = app;
  app.booted = true;
  globalThis.window = new EventTarget();
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
  const page = renderer.createApp({ ...definePage({ name: 'test', tabs }), render: () => null });
  t.after(() => { page.unmount(); app.booted = booted; delete globalThis.window; });
  const vm = page.mount({});
  await nextTick();
  vm.pg.sort = 'old';
  vm.pg.dir = 'asc';
  vm.pg.pageSize += 1;
  vm.tabKey = 'second';
  await nextTick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].key, 'second');
  assert.equal(calls[1].params.sort, null);
  assert.equal(calls[1].params.dir, null);
  assert.equal(calls[1].params.pageSize, calls[0].params.pageSize);
  assert.equal(calls[1].params.pageSize, vm.pg.pageSize);
});

for (const outcome of ['resolve', 'reject']) {
  test(`A → B → A 命中缓存，B 的迟到 ${outcome} 不改列表、页码或加载状态`, async () => {
    const { createPageLoader } = await import('../../frontend/src/lib/pageLoader.js');
    const state = {};
    const { load } = createPageLoader(state);
    const first = { key: 'A', request: () => 'cached' };
    await load(first);
    const pending = Promise.withResolvers();
    let updates = 0;
    const old = load({ key: 'B', request: () => pending.promise, onLoaded: () => updates++ });
    assert.equal(state.loading, true);
    await load({ key: 'A', request: () => 'unexpected' });
    const expected = { data: 'cached', error: null, loading: false };
    assert.deepEqual(state, expected);
    pending[outcome](outcome === 'resolve' ? 'late' : new Error('late'));
    await old;
    assert.deepEqual(state, expected);
    assert.equal(updates, 0);
    await load({ key: 'B', request: () => 'fresh' });
    assert.equal(state.data, 'fresh');
  });
}

test('过期请求的 finally 不结束新请求，无加载器页面不会被旧结果覆盖', async () => {
  const { createPageLoader } = await import('../../frontend/src/lib/pageLoader.js');
  const state = {};
  const { load } = createPageLoader(state);
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  const first = load({ key: 'A', request: () => a.promise });
  const second = load({ key: 'B', request: () => b.promise });
  a.resolve('old');
  await first;
  assert.equal(state.loading, true);
  await load();
  b.resolve('late');
  await second;
  assert.deepEqual(state, { data: {}, error: null, loading: false });
});

test('强刷、清除缓存及当前请求报错仍然生效', async () => {
  const { createPageLoader } = await import('../../frontend/src/lib/pageLoader.js');
  const state = {};
  const { load, clear } = createPageLoader(state);
  let count = 0;
  const page = { key: 'A', request: () => ++count };
  await load(page);
  await load({ ...page, force: true });
  assert.equal(state.data, 2);
  clear();
  await load(page);
  assert.equal(state.data, 3);
  const error = new Error('offline');
  await load({ key: 'B', request: () => Promise.reject(error) });
  assert.deepEqual(state, { data: null, error, loading: false });
});
