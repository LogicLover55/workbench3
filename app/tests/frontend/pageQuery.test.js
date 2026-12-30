'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function fixture(t, tab = {}, query = {}) {
  const { effectScope, nextTick, ref } = await import('../../frontend/src/vue.js');
  const { app } = await import('../../frontend/src/stores/app.js');
  const { usePageQuery } = await import('../../frontend/src/lib/usePageQuery.js');
  const { book, booted, periods } = app;
  Object.assign(app, { book: 'demo', booted: true, periods: {} });
  const T = {
    query: ref(query), search: ref(''), active: ref(true),
    setQuery(patch) {
      const next = { ...T.query.value, ...patch };
      for (const key of Object.keys(next)) if (next[key] == null) delete next[key];
      T.query.value = next;
    },
  };
  const calls = [];
  const tabs = [{
    key: 'main', paged: true,
    load(ctx, params) {
      calls.push({ ctx, params });
      return { items: [{ id: 'one' }, { id: 'two' }], total: 52, pages: 3 };
    },
    ...tab,
  }];
  const scope = effectScope();
  t.after(() => { scope.stop(); Object.assign(app, { book, booted, periods }); });
  const page = scope.run(() => usePageQuery({ def: { name: 'demo' }, tabs, T, closeDrawer() {} }));
  await nextTick();
  return { page, calls, T, app, nextTick };
}

test('缓存键与请求共用查询快照，深链的账簿、目标行和业务月互不串用', async t => {
  const { page, calls, T, nextTick } = await fixture(t, {}, { book: 'A', status: 'test', open: '1', period: '2025-01', p: '2' });
  assert.equal(calls[0].params.page, 2);
  assert.equal(calls[0].ctx.period, null);
  T.setQuery({ book: 'B' });
  await nextTick();
  T.setQuery({ open: '2' });
  await nextTick();
  T.setQuery({ period: '2025-02' });
  await nextTick();
  assert.deepEqual(calls.map(({ ctx: { query: q } }) => [q.book, q.open, q.period]), [
    ['A', '1', '2025-01'], ['B', '1', '2025-01'], ['B', '2', '2025-01'], ['B', '2', '2025-02'],
  ]);
  T.setQuery({ book: 'A', open: '1', period: '2025-01' });
  await nextTick();
  assert.equal(calls.length, 4);
  T.setQuery({ p: '3' });
  await nextTick();
  assert.equal(page.pg.page, 3);
  assert.equal(calls.at(-1).params.page, 3);
});

test('状态、两级筛选和范围只发一次请求，换范围清掉第二维并重置页码', async t => {
  const { page, calls, T, nextTick } = await fixture(t, {
    view: { opts: [{ v: 'open' }, { v: 'all' }] },
    kpis: () => [{ key: 'k', where: { status: 'active' } }],
    chips: () => [{ key: 'c', where: { group: 'demo' } }],
    chips2: () => [{ key: 'd', where: { side: 'right' } }],
  });
  page.onKpi({ key: 'k' });
  await nextTick();
  page.onChip({ key: 'c' });
  await nextTick();
  page.onChip2({ key: 'd' });
  await nextTick();
  assert.equal(calls.length, 4);
  const { status, group, side } = calls.at(-1).params;
  assert.deepEqual({ status, group, side }, { status: 'active', group: 'demo', side: 'right' });
  page.onPage(2);
  await nextTick();
  page.onView('all');
  await nextTick();
  assert.equal(calls.length, 6);
  assert.equal(T.query.value.chip2, undefined);
  assert.equal(calls.at(-1).params.side, undefined);
  assert.equal(calls.at(-1).params.page, 1);
  assert.equal(calls.at(-1).params.view, 'all');
  page.onSort({ fields: ['amount', 'id'], dir: 'desc' });
  page.onSize(20);
  await nextTick();
  assert.equal(calls.at(-1).params.sort, 'amount,id');
  assert.equal(calls.at(-1).params.pageSize, 20);
});

test('期间深链写入模块，后台切换账簿或期间仅在恢复时加载最新上下文', async t => {
  const { page, calls, T, app, nextTick } = await fixture(t, { period: true }, { period: '2025-03', p: '2' });
  assert.equal(calls[0].ctx.period, '2025-03');
  assert.equal(T.query.value.period, undefined);
  T.active.value = false;
  app.book = 'other';
  page.pickPeriod('2025-04');
  await nextTick();
  assert.equal(calls.length, 1);
  T.active.value = true;
  await nextTick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].ctx.book, 'other');
  assert.equal(calls[1].ctx.period, '2025-04');
  assert.equal(calls[1].params.page, 1);
});

test('越界页码命中缓存时也恢复服务端修正后的页码', async t => {
  let loads = 0;
  const { page, T, nextTick } = await fixture(t, {
    load(_ctx, params) { loads += 1; return { page: Math.min(params.page, 2), pages: 2 }; },
  });
  page.onPage(3);
  await nextTick();
  assert.equal(page.pg.page, 2);
  page.onPage(1);
  await nextTick();
  page.onPage(3);
  await nextTick();
  assert.equal(loads, 2);
  assert.equal(page.pg.page, 2);
  assert.equal(T.query.value.p, 2);
});

test('分页搜索只发最后一次关键词', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, T, nextTick } = await fixture(t);
  T.search.value = 'o';
  await nextTick();
  t.mock.timers.tick(150);
  T.search.value = 'one';
  await nextTick();
  t.mock.timers.tick(299);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  assert.equal(calls[1].params.keyword, 'one');
});

test('非分页列表直接在本地应用筛选和搜索', async t => {
  const local = await fixture(t, { paged: false, chips: () => [{ key: 'one', filter: r => r.id === 'one' }] });
  local.page.onChip({ key: 'one' });
  await local.nextTick();
  assert.equal(local.page.total.value, 1);
  local.T.search.value = 'two';
  await local.nextTick();
  assert.equal(local.page.total.value, 0);
  assert.equal(local.calls.length, 1);
});
