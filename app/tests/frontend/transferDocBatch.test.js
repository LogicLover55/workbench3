'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('转账批次剔除异步查到的已暂存行，切单后丢弃旧凭证预演', async t => {
  const { createRenderer, nextTick, h, ref } = await import('../../frontend/src/vue.js');
  const { default: Batch } = await import('../../frontend/src/components/TransferDocBatch.js');
  const { api } = await import('../../frontend/src/api/endpoints.js');
  const preview = Promise.withResolvers();
  t.mock.method(api.transfer, 'docBatches', async () => ({ items: [] }));
  t.mock.method(api.transfer, 'vouchers', async () => ({ items: [] }));
  t.mock.method(api.transfer, 'voucherPreview', () => preview.promise);
  const data = ref({ docs: [{ docKey: 'test', rows: [{ kind: 'book' }, { kind: 'book' }] }] });
  const renderer = createRenderer({
    createComment: () => ({}), insert() {}, remove() {}, parentNode: () => ({}), nextSibling: () => null,
  });
  const component = { ...Batch, render: () => null };
  const host = renderer.createApp({ render: () => h(component, { ref: 'batch', data: data.value }) });
  const vm = host.mount({}).$refs.batch;
  t.after(() => host.unmount());
  await nextTick();
  vm.selectAll();
  assert.equal(vm.selected.length, 2);
  vm.st.taken = new Set(['test#0']);
  await nextTick();
  assert.deepEqual(vm.selected.map(vm.keyOf), ['test#1']);
  const request = vm.askVoucher();
  data.value = { docs: [] };
  await nextTick();
  preview.resolve({ plans: [{ docKey: 'test', rowIndex: 1 }] });
  await request;
  assert.equal(vm.st.voucherPreviewOpen, false);
  assert.equal(vm.canGenerate, false);
});
