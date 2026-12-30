// 纯函数：期间（YYYY-MM）。默认当月按 Asia/Shanghai（UTC+8，无夏令时）；账簿有期间范围时取范围内最近期。
//   期间条样式与交互参考 2.0 assets/periods.js（月份胶囊 + 每月凭证张数 + 本月标记 + 当前选择提示），这里只放逻辑。

const PAD2 = n => String(n).padStart(2, '0');
export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 当前月份（Asia/Shanghai） */
export function shanghaiMonth(now = Date.now()) {
  return new Date(Number(now) + 8 * 3600000).toISOString().slice(0, 7);
}

/** 默认期间：当月；早于范围起点取起点，晚于范围终点取终点（范围内最近期） */
export function defaultPeriod(range, now = Date.now()) {
  const cur = shanghaiMonth(now);
  if (!range || !PERIOD_RE.test(range.from || '') || !PERIOD_RE.test(range.to || '')) return cur;
  if (cur < range.from) return range.from;
  if (cur > range.to) return range.to;
  return cur;
}

/** 某年 12 个月的胶囊（count 来自 /api/v3/periods；不在账簿范围内的月份 out=true，可点但置灰） */
export function monthChips(year, months, range, value, now = Date.now()) {
  const byP = new Map((months || []).map(m => [m.period, m]));
  const cur = shanghaiMonth(now);
  const out = [];
  for (let i = 1; i <= 12; i++) {
    const p = `${year}-${PAD2(i)}`;
    const m = byP.get(p);
    const vouchers = m ? Number(m.vouchers) || 0 : 0;
    const docs = m ? Number(m.docs) || 0 : 0;
    const outOfRange = !!(range && PERIOD_RE.test(range.from || '') && PERIOD_RE.test(range.to || '') && (p < range.from || p > range.to));
    out.push({ period: p, label: String(i), on: value === p, now: p === cur, empty: !vouchers && !docs, out: outOfRange, vouchers, docs,
      title: `${i} 月${p === cur ? '（本月）' : ''} · ${vouchers} 张凭证 · ${docs} 张单据${outOfRange ? ' · 超出账簿期间范围' : ''}` });
  }
  return out;
}

/** 可选年度：范围内的年份 ∪ 有数据的年份 ∪ 当前值所在年 */
export function yearsOf(range, months, value) {
  const s = new Set((months || []).map(m => String(m.period).slice(0, 4)));
  if (range && PERIOD_RE.test(range.from || '') && PERIOD_RE.test(range.to || '')) for (let y = Number(range.from.slice(0, 4)); y <= Number(range.to.slice(0, 4)); y++) s.add(String(y));
  if (PERIOD_RE.test(value || '')) s.add(value.slice(0, 4));
  return [...s].sort();
}

/** 「当前选择」文案 */
export function periodText(value) {
  if (!PERIOD_RE.test(value || '')) return '全部期间';
  return `${value.slice(0, 4)} 年 ${Number(value.slice(5))} 月`;
}

/** 相邻月份（dir = ±1） */
export function shiftMonth(value, dir) {
  if (!PERIOD_RE.test(value || '')) return value;
  let y = Number(value.slice(0, 4)); let m = Number(value.slice(5)) + (dir < 0 ? -1 : 1);
  if (m < 1) { m = 12; y -= 1; } else if (m > 12) { m = 1; y += 1; }
  return `${y}-${PAD2(m)}`;
}
