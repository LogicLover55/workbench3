// 纯函数：取字段、找列表、文本化（接口结构与 2.1 一致，但字段有 camel/snake 两种写法，统一在这里兜）

/** 页面声明可能依赖尚未返回的数据。保留显式 null，只在抛错或 undefined 时用缺省值。 */
export function safe(read, fallback) {
  try {
    const value = read();
    return value === undefined ? fallback : value;
  } catch (e) { return fallback; }
}

export function pick(o, ...keys) {
  if (!o || typeof o !== 'object') return null;
  for (const k of keys) {
    const v = k.includes('.') ? k.split('.').reduce((a, p) => (a == null ? a : a[p]), o) : o[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

const PREFER = ['items', 'rows', 'list', 'docs', 'cells', 'checks', 'candidates', 'lines', 'data'];

/** 从接口数据里找主列表：数组本身 → 常用键 → 第一个“对象数组”字段 */
export function findArray(data, prefer = PREFER) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const k of prefer) if (Array.isArray(data[k])) return data[k];
  for (const v of Object.values(data)) {
    if (Array.isArray(v) && v.length && v.every(x => x && typeof x === 'object' && !Array.isArray(x))) return v;
  }
  return [];
}

export function isScalar(v) {
  return v === null || ['string', 'number', 'boolean'].includes(typeof v);
}

/** 任意值 → 安全显示文本（只做文本，绝不产出 HTML） */
export function textOf(v, max = 400) {
  if (v === null || v === undefined || v === '') return '--';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v === 'object') {
    let s;
    try { s = JSON.stringify(v); } catch (e) { s = String(v); }
    return s.length > max ? s.slice(0, max) + '…' : s;
  }
  const s = String(v);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** 对象 → [key, value] 列表（详情抽屉的字段区），排除指定键 */
export function entriesOf(o, exclude = []) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return [];
  const ex = new Set(exclude);
  return Object.entries(o).filter(([k]) => !ex.has(k) && !k.startsWith('_'));
}

/** 客户端搜索：任一标量字段包含关键字（金额按元文本也可搜） */
export function matchText(row, kw) {
  const k = String(kw || '').trim().toLowerCase();
  if (!k) return true;
  if (!row || typeof row !== 'object') return false;
  for (const v of Object.values(row)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') continue;
    if (String(v).toLowerCase().includes(k)) return true;
  }
  return false;
}

/** 无列配置时按首行标量字段自动生成列（最多 n 列）；nameOf：字段名 → 界面列名（P4 二次修订：传入中文字段字典，不显示英文键） */
export function autoColumns(rows, n = 8, nameOf = k => k) {
  const first = (rows || []).find(r => r && typeof r === 'object');
  if (!first) return [];
  return Object.keys(first)
    .filter(k => isScalar(first[k]) && !k.startsWith('_'))
    .slice(0, n)
    .map(k => ({ key: k, label: nameOf(k), type: /cents$|Cents$/.test(k) ? 'money' : 'text' }));
}
