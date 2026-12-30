'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 日期与账期归一：业务日期 YYYY-MM-DD；时间戳 YYYY-MM-DD HH:MM:SS；账期 YYYY-MM

const pad = n => String(n).padStart(2, '0');

/** 取日期部分：容忍 2026-10-12 09:23 / 2026/10/12 / 20261012 / ISO */
function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

/** 统一时间戳：无法解析则返回当前时间（用于 first_seen 等审计字段） */
function toDateTime(v, fallbackNow = false) {
  if (v === null || v === undefined || v === '') {
    return fallbackNow ? now() : null;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (m) {
    return `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4] || 0)}:${pad(m[5] || 0)}:${pad(m[6] || 0)}`;
  }
  return fallbackNow ? now() : null;
}

/** 当前时间戳（本地时区，Asia/Shanghai） */
function now() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 年 + 月 → 账期 YYYY-MM */
function toPeriod(year, month) {
  if (!year || !month) return null;
  return `${year}-${pad(Number(month))}`;
}

/** 日期 → 账期 YYYY-MM */
function periodOf(dateStr) {
  const d = toDate(dateStr);
  return d ? d.slice(0, 7) : null;
}

/** 账期 → 期号（去前导零），"2026-08" → 8 */
function periodNo(period) {
  if (!period) return null;
  const m = String(period).match(/(\d{4})-(\d{1,2})/);
  return m ? Number(m[2]) : null;
}

/** 账期 → "08期" */
function periodLabel(period) {
  const n = periodNo(period);
  return n === null ? '' : `${pad(n)}期`;
}

/** 两个日期相差天数（用于匹配窗口判定，≤60 天） */
function daysBetween(a, b) {
  const da = toDate(a), db2 = toDate(b);
  if (!da || !db2) return null;
  const t1 = Date.parse(da + 'T00:00:00Z');
  const t2 = Date.parse(db2 + 'T00:00:00Z');
  if (Number.isNaN(t1) || Number.isNaN(t2)) return null;
  return Math.abs(t1 - t2) / 86400000;
}

module.exports = { toDate, toDateTime, now, toPeriod, periodOf, periodNo, periodLabel, daysBetween };
