'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function fixture() {
  const { useRowDrawer } = await import('../../frontend/src/lib/useRowDrawer.js');
  const rows = { value: [] }, requests = [];
  const detail = { value: { load() {
    const request = Promise.withResolvers();
    requests.push(request);
    return request.promise;
  } } };
  const controls = useRowDrawer({ rows, rowKeyOf: r => r.id, detail, ctx: () => ({}) });
  return { ...controls, rows, detail, requests };
}

test('同一行关闭重开，旧请求的失败不能清空新请求的加载状态', async () => {
  const { openRow, closeDrawer, drawer, requests } = await fixture();
  const old = openRow({ id: 1 });
  closeDrawer();
  const fresh = openRow({ id: 1 });
  requests[0].reject(new Error('old'));
  await old;
  assert.equal(drawer.error, '');
  assert.equal(drawer.loading, true);
  requests[1].resolve({ chain: { oa: true } });
  await fresh;
  assert.equal(drawer.row.chain.oa, true);
  assert.equal(drawer.stamp, 2);
  assert.equal(drawer.loading, false);
});

test('写后刷新取最新行，旧详情不能覆盖刷新结果，退出筛选后仍可重拉', async () => {
  const { openRow, refreshDrawer, drawer, requests, rows } = await fixture();
  const old = openRow({ id: 1, label: 'old' });
  rows.value = [{ id: 1, label: 'fresh' }];
  const fresh = refreshDrawer();
  requests[1].resolve({ label: 'fresh' });
  await fresh;
  requests[0].resolve({ label: 'old' });
  await old;
  assert.equal(drawer.row.label, 'fresh');
  assert.equal(drawer.data.label, 'fresh');
  rows.value = [];
  const again = refreshDrawer();
  requests[2].resolve({ chain: { oa: true } });
  await again;
  assert.equal(drawer.row.chain.oa, true);
});

test('无行键的详情关闭后不再写回，切换静态详情不残留加载指示', async () => {
  const { openRow, closeDrawer, focusRow, detail, drawer, requests } = await fixture();
  const old = openRow({});
  closeDrawer();
  focusRow({});
  requests[0].resolve({ label: 'old' });
  await old;
  assert.equal(drawer.open, false);
  assert.equal(drawer.data, null);
  const late = openRow({});
  detail.value = null;
  await focusRow({ label: 'static' });
  assert.equal(drawer.loading, false);
  requests[1].resolve({ label: 'old' });
  await late;
  assert.equal(drawer.data, null);
});
