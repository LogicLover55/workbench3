// 筛选片顺序：默认固定顺序由后端给（process-types.json#order → labels.processTypeOrder），
// 用户可拖动调整，顺序按页面存 localStorage（wb3.chipOrder.<页面名>），未保存过=固定顺序。
export const chipOrderKey = page => 'wb3.chipOrder.' + page;

/** 按保存的顺序重排筛选片；保存里没有的（新增类型）按原顺序排在最后 */
export function applyChipOrder(chips, saved) {
  const list = Array.isArray(chips) ? chips : [];
  if (!Array.isArray(saved) || !saved.length) return list;
  const pos = new Map(saved.map((k, i) => [String(k), i]));
  return list.map((c, i) => ({ c, i, p: pos.has(c.key) ? pos.get(c.key) : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => (a.p - b.p) || (a.i - b.i))
    .map(x => x.c);
}

/** 把 fromKey 拖到 toKey 的位置，返回重排后的 key 数组（其它 key 相对顺序不变） */
export function moveChip(chips, fromKey, toKey) {
  const keys = (chips || []).map(c => c.key);
  const from = keys.indexOf(fromKey);
  const to = keys.indexOf(toKey);
  if (from < 0 || to < 0 || from === to) return keys;
  const out = keys.slice();
  const moved = out.splice(from, 1)[0];
  out.splice(to, 0, moved);
  return out;
}

/** 读/写本地保存的顺序（存坏值/无存储时按空处理） */
export function loadChipOrder(store, page) {
  try {
    const raw = store && store.getItem(chipOrderKey(page));
    const j = raw ? JSON.parse(raw) : null;
    return Array.isArray(j) ? j.map(String) : [];
  } catch (e) { return []; }
}
export function saveChipOrder(store, page, order) {
  try { if (store) store.setItem(chipOrderKey(page), JSON.stringify((order || []).map(String))); } catch (e) { /* 存储不可用时忽略 */ }
}
