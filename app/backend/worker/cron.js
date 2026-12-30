'use strict';
/**
 * 最小 cron 解析器（2026-12-07 新建）
 *
 * 为什么不引第三方包：3.0 全链路零 npm 依赖（自带 bin/node.exe + node:sqlite），
 * 为 6 条固定 job 引入 node-cron 不划算，也不符合既有约束。
 *
 * 支持语法（够覆盖 job_def 现有全部 cron）：
 *   *       任意
 *   n       单值
 *   a-b     范围
 *   a-b/n   范围 + 步长
 *   * /n    步长（写成 "*&#47;n"）
 *   a,b,c   列表（可与上面组合）
 * 字段顺序：分 时 日 月 周（5 段，不支持秒/年）。周：0=周日 … 6=周六。
 *
 * 日 与 周 的语义按标准 cron：两者都受限时取「或」，否则取「与」。
 * 例：`0 9 1 * 1` = 每月 1 号 或 每周一 的 09:00。
 */

function parseField(expr, min, max, name) {
  const set = new Set();
  const text = String(expr).trim();
  if (!text) throw new Error(`cron ${name} 字段为空`);
  for (const part of text.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const slash = p.indexOf('/');
    let step = 1;
    let range = p;
    if (slash >= 0) {
      step = Number(p.slice(slash + 1));
      range = p.slice(0, slash) || '*';
      if (!Number.isInteger(step) || step <= 0) throw new Error(`cron ${name} 步长非法：${p}`);
    }
    let lo; let hi;
    if (range === '*') { lo = min; hi = max; } else if (range.includes('-')) {
      const seg = range.split('-');
      lo = Number(seg[0]); hi = Number(seg[1]);
    } else {
      lo = Number(range);
      hi = slash >= 0 ? max : lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) throw new Error(`cron ${name} 数值非法：${p}`);
    if (lo < min || hi > max || lo > hi) throw new Error(`cron ${name} 越界（${min}-${max}）：${p}`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  if (!set.size) throw new Error(`cron ${name} 解析为空：${text}`);
  return set;
}

const CACHE = new Map();

function compile(cron) {
  const key = String(cron || '').trim();
  if (CACHE.has(key)) return CACHE.get(key);
  const parts = key.split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron 需要 5 段（分 时 日 月 周），收到：${key}`);
  const spec = {
    minute: parseField(parts[0], 0, 59, '分'),
    hour: parseField(parts[1], 0, 23, '时'),
    dom: parseField(parts[2], 1, 31, '日'),
    month: parseField(parts[3], 1, 12, '月'),
    dow: parseField(parts[4], 0, 6, '周'),
    domRestricted: parts[2].trim() !== '*',
    dowRestricted: parts[4].trim() !== '*',
  };
  CACHE.set(key, spec);
  return spec;
}

/** cron 是否在给定时刻命中（精确到分钟） */
function cronMatch(cron, date = new Date()) {
  const s = compile(cron);
  if (!s.minute.has(date.getMinutes())) return false;
  if (!s.hour.has(date.getHours())) return false;
  if (!s.month.has(date.getMonth() + 1)) return false;
  const domOk = s.dom.has(date.getDate());
  const dowOk = s.dow.has(date.getDay());
  if (s.domRestricted && s.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/** 从 from 起往后找下一次命中（最多找 days 天），用于展示与补跑判断；找不到返回 null */
function nextMatch(cron, from = new Date(), days = 40) {
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = days * 24 * 60;
  for (let i = 0; i < limit; i += 1) {
    if (cronMatch(cron, d)) return new Date(d.getTime());
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

/** 今天该 cron 的最近一次「已过点」时刻（用于开机补跑）；没有则 null */
function lastDueBefore(cron, now = new Date()) {
  const start = new Date(now.getTime());
  start.setSeconds(0, 0);
  for (let i = 0; i <= 24 * 60; i += 1) {
    if (cronMatch(cron, start)) return new Date(start.getTime());
    start.setMinutes(start.getMinutes() - 1);
  }
  return null;
}

module.exports = { cronMatch, nextMatch, lastDueBefore, _parseField: parseField };
