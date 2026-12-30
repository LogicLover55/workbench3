// 纯函数：排序与列配置（DataTable 的行为层）

function isNumLike(v) {
  return typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && /^-?\d+(\.\d+)?$/.test(v.trim()));
}
const isEmpty = v => v === null || v === undefined || v === '';

/** 比较两个值：数字按数值，其余按中文自然序；空值另行处理 */
export function cmp(a, b) {
  if (isNumLike(a) && isNumLike(b)) return Number(a) - Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  return String(a).localeCompare(String(b), 'zh-Hans-CN', { numeric: true });
}

/** 稳定排序；空值无论升降序都排最后 */
export function sortRows(rows, getter, dir) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  if (!dir) return list;
  const m = dir === 'desc' ? -1 : 1;
  return list
    .map((r, i) => [r, i, getter(r)])
    .sort((x, y) => {
      const ex = isEmpty(x[2]), ey = isEmpty(y[2]);
      if (ex && ey) return x[1] - y[1];
      if (ex) return 1;
      if (ey) return -1;
      return (cmp(x[2], y[2]) * m) || (x[1] - y[1]);
    })
    .map(x => x[0]);
}

/** 点击表头：同列 asc → desc → 取消；换列从 asc 开始 */
export function nextSort(curKey, curDir, key) {
  if (curKey !== key) return { key, dir: 'asc' };
  if (curDir === 'asc') return { key, dir: 'desc' };
  if (curDir === 'desc') return { key: null, dir: null };
  return { key, dir: 'asc' };
}

const COL_PREFIX = 'wb3.cols.';

/** 读列配置：只保留当前仍存在的列；无保存值时按 defaultHidden */
export function loadColState(storage, id, columns) {
  const keys = (columns || []).map(c => c.key);
  const dflt = { hidden: (columns || []).filter(c => c.defaultHidden).map(c => c.key) };
  if (!storage || !id) return dflt;
  let saved = null;
  try { saved = JSON.parse(storage.getItem(COL_PREFIX + id) || 'null'); } catch (e) { saved = null; }
  if (!saved || !Array.isArray(saved.hidden)) return dflt;
  return { hidden: saved.hidden.filter(k => keys.includes(k)) };
}

export function saveColState(storage, id, state) {
  if (!storage || !id) return false;
  try { storage.setItem(COL_PREFIX + id, JSON.stringify({ hidden: state.hidden || [] })); return true; } catch (e) { return false; }
}

export function clearColState(storage, id) {
  if (!storage || !id) return;
  try { storage.removeItem(COL_PREFIX + id); } catch (e) { /* 存储不可用时忽略 */ }
}

/** 至少保留一列可见 */
export function toggleHidden(hidden, key, allKeys) {
  const h = new Set(hidden || []);
  if (h.has(key)) h.delete(key);
  else if ((allKeys || []).filter(k => !h.has(k)).length > 1) h.add(key);
  return [...h];
}

/** 多选：按行键切换；全选/全不选 */
export function toggleKey(selected, key) {
  const s = new Set(selected || []);
  if (s.has(key)) s.delete(key); else s.add(key);
  return [...s];
}
export function toggleAllKeys(selected, keys) {
  const s = new Set(selected || []);
  const all = keys.length > 0 && keys.every(k => s.has(k));
  if (all) { keys.forEach(k => s.delete(k)); } else { keys.forEach(k => s.add(k)); }
  return [...s];
}
