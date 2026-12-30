// 纯函数：金额/日期/新鲜度格式化（不依赖 Vue / DOM，node 测试可直接 import）

/** 整数分 → 元文本（千分位、两位小数）；null/非数 → empty。全程整数运算，不经浮点除法 */
export function yuan(cents, empty = '--') {
  if (cents === null || cents === undefined || cents === '') return empty;
  const n = Number(cents);
  if (!Number.isFinite(n)) return empty;
  const neg = n < 0;
  const a = Math.abs(Math.round(n));
  const y = Math.floor(a / 100);
  const f = a % 100;
  return (neg ? '-' : '') + String(y).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + String(f).padStart(2, '0');
}

/** 金额正负号：'neg' | 'zero' | 'pos' | null */
export function signOf(cents) {
  if (cents === null || cents === undefined || cents === '') return null;
  const n = Number(cents);
  if (!Number.isFinite(n)) return null;
  return n < 0 ? 'neg' : (n === 0 ? 'zero' : 'pos');
}

export function dateText(s, len = 16, empty = '--') {
  if (s === null || s === undefined || s === '') return empty;
  return String(s).replace('T', ' ').slice(0, len);
}

/** 解析 'YYYY-MM-DD HH:mm:ss' / ISO；失败返回 null */
export function parseTime(s) {
  if (!s) return null;
  if (typeof s === 'number') return Number.isFinite(s) ? s : null;
  const str = String(s).trim();
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} /.test(str) ? str.replace(' ', 'T') : str);
  return Number.isFinite(t) ? t : null;
}

export function hoursSince(s, now = Date.now()) {
  const t = parseTime(s);
  if (t === null) return null;
  return Math.max(0, (now - t) / 3600000);
}

/** 超过 hours 小时未同步（取不到时间也视为过期，宁报勿漏） */
export function isStale(s, hours = 12, now = Date.now()) {
  const h = hoursSince(s, now);
  return h === null || h > hours;
}

export function countText(n) {
  const v = Number(n);
  return Number.isFinite(v) ? String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '--';
}
