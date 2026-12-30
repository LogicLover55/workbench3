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

// 查询缺省可选已登记的默认账簿。显式传入未知、禁用或当前表单不支持的账簿时不代选。
function contextBook(registry, requested, formBooks) {
  if (requested != null && typeof requested !== 'string') return null;
  const key = requested?.trim() || defaultBook(registry);
  if (!key || !scopeBooks(registry).includes(key)) return null;
  if (formBooks !== undefined && (!Object.hasOwn(formBooks || {}, key) || !formBooks[key])) return null;
  return key;
}

// 旧抓取器另读一份快照。按名称或 PK 指定账簿时也要核对登记项，不能因快照顺序选错主体。
function snapshotBook(registry, snapshot, requested) {
  const arg = typeof requested === 'string' ? requested.trim() : requested;
  let key = contextBook(registry, arg);
  if (!key && arg && typeof arg === 'string') {
    const hits = registry.books.filter(b => b.key === arg || b.pk === arg || b.label === arg);
    if (hits.length === 1) key = contextBook(registry, hits[0].key);
  }
  const book = registry.books.find(b => b.key === key);
  const matches = snapshot.filter(b => b.key === key && !b.archived);
  const hit = matches[0];
  if (!key || matches.length !== 1 || !book?.pk || hit.pk !== book.pk ||
    (hit.ncc?.orgPk && hit.ncc.orgPk !== book.ncc?.orgPk)) {
    throw new Error((arg ? '指定账簿' : '默认账簿') + '未启用或与 NCC 快照的账簿、组织不一致，请核对配置');
  }
  return hit;
}

function defaultSnapshotBook(registry, snapshot) { return snapshotBook(registry, snapshot); }

module.exports = { scopeBooks, defaultBook, contextBook, defaultSnapshotBook, snapshotBook };
