'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../../backend/app/config');
const { defaultBook, scopeBooks } = require('../../backend/domain/rules/bookScope');
const { projectTargets } = require('../../backend/domain/rules/yishuiProjects');
const { proIdWhitelist } = require('../../backend/domain/rules/invoiceMatch');

test('默认账簿只从已启用的登记项选，不把指定但不可用的账簿改成另一本', () => {
  const books = [{ key: 'a' }, { key: 'b_1', inScope: true }, { key: 'c', inScope: true }];
  assert.deepEqual(scopeBooks({ books }), ['b_1', 'c']);
  assert.equal(defaultBook({ books }), 'b_1');
  assert.equal(defaultBook({ books, scope: { defaultBook: 'c' } }), 'c');
  assert.equal(defaultBook({ books, scope: { defaultBook: 'a' } }), null);
  assert.equal(defaultBook({ books: [] }), null);
});

test('脱敏版的成本、发票明细、正式发票项目范围各自保持原顺序和边界', () => {
  const cfg = load();
  const { costs, invoiceNames } = projectTargets(cfg.books, cfg.rules);
  assert.deepEqual(costs.map(p => p.proId), [9001, 9002, 9011, 9003, 9010, 9004]);
  assert.deepEqual(Object.keys(invoiceNames), ['proj_a', 'proj_c', 'proj_d', 'proj_b']);
  assert.equal(invoiceNames.proj_d.length, 2);
  assert.equal(invoiceNames.proj_b.length, 1);
  assert.ok(Object.values(invoiceNames).flat().every(n => n.startsWith(cfg.rules.yishuiProjects.invoiceEntity)));
  assert.deepEqual(proIdWhitelist(cfg.rules, cfg), new Set(['9001', '9002', '9003', '9004']));
});

test('新增账簿可参与 T0 匹配，但不自动扩大外部抓取范围，禁用的账簿不抓取', () => {
  const cfg = load();
  const registry = structuredClone(cfg.books);
  registry.books[0].inScope = false;
  registry.books.push({ key: 'new_1', inScope: true, yishui: { proId: '777' } });
  const { costs, invoiceNames } = projectTargets(registry, cfg.rules);
  for (const book of ['new_1', registry.books[0].key]) {
    assert.equal(Object.hasOwn(invoiceNames, book), false);
    assert.equal(costs.some(c => c.book === book), false);
  }
  assert.ok(proIdWhitelist(cfg.rules, { books: registry }).has('777'));
});

test('按参数刷新凭证接受已登记的下划线账簿，未知账簿在查询前被拒绝', async () => {
  const { refreshVoucherLinesByParams } = require('../../backend/p7/refresh_lines');
  // 故意使用非法期间，在任何数据库操作或外部请求之前终止。
  const check = book => refreshVoucherLinesByParams({ body: { book, period: 'bad', no: '1' } });
  await assert.rejects(check(defaultBook(load().books)), /period/);
  await assert.rejects(check('missing'), /book/);
});
