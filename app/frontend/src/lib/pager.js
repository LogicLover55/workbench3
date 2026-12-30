// 纯函数：分页条（页码列表、每页条数本地保存）

export const PAGE_SIZES = [20, 50, 100, 200];
export const DEFAULT_PAGE_SIZE = 50;
const PS_PREFIX = 'wb3.pageSize.';

/** 页码列表：首尾常显，当前页前后各 2 页，其余以 '…' 折叠 */
export function pageList(page, pages) {
  const n = Math.max(1, Number(pages) || 1); const p = Math.min(Math.max(1, Number(page) || 1), n);
  const set = new Set([1, n]);
  for (let i = p - 2; i <= p + 2; i++) if (i >= 1 && i <= n) set.add(i);
  const arr = [...set].sort((a, b) => a - b);
  const out = [];
  arr.forEach((x, i) => { if (i && x - arr[i - 1] > 1) out.push('…'); out.push(x); });
  return out;
}

export function rangeText(page, pageSize, total) {
  const t = Number(total) || 0;
  if (!t) return '共 0 条';
  const a = (Math.max(1, page) - 1) * pageSize + 1; const b = Math.min(t, a + pageSize - 1);
  return `共 ${t} 条 · 第 ${a}–${b} 条`;
}

/** 每页条数：按表保存；非法值回默认 */
export function loadPageSize(storage, id, sizes = PAGE_SIZES) {
  let v = null;
  try { v = storage && id ? Number(storage.getItem(PS_PREFIX + id)) : null; } catch (e) { v = null; }
  return sizes.includes(v) ? v : DEFAULT_PAGE_SIZE;
}

export function savePageSize(storage, id, size, sizes = PAGE_SIZES) {
  if (!storage || !id || !sizes.includes(Number(size))) return false;
  try { storage.setItem(PS_PREFIX + id, String(size)); return true; } catch (e) { return false; }
}
