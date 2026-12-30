'use strict';

function scopeBooks(registry) {
  return registry.books.filter(b => b.inScope).map(b => b.key);
}

// 旧账簿表未配置默认值时按登记顺序选择。显式指定的账簿不可用时不转到其他账簿。
function defaultBook(registry) {
  const active = scopeBooks(registry);
  const key = registry.scope?.defaultBook;
  if (key === undefined) return active[0] ?? null;
  return active.includes(key) ? key : null;
}

module.exports = { scopeBooks, defaultBook };
