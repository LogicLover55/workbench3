'use strict';
// 网关公共小工具：整数分金额、规范化哈希、上海时区时间（纯函数，无 I/O）
const crypto = require('crypto');

class GatewayError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'GatewayError'; this.code = code;
    this.status = { LIVE_DISABLED: 403, EXTERNAL_DENIED: 403, LEASE_BUSY: 409, IN_FLIGHT: 409, WRITE_UNKNOWN_PENDING: 409, BAD_PAYLOAD: 400, UNKNOWN_ACTION: 404, NOT_IMPLEMENTED: 501, NOT_FOUND: 404, BAD_STATE: 409 }[code] || 500;
    if (extra) Object.assign(this, extra);
  }
}

/** 适配器错误：kind 决定网关如何定性（只有能证明"没发出去/被明确拒绝"的才算 failed，其余一律 write_unknown） */
class AdapterError extends Error {
  constructor(kind, message, extra) { super(message); this.name = 'AdapterError'; this.kind = kind; if (extra) Object.assign(this, extra); }
}
AdapterError.KINDS = ['rejected', 'not_sent', 'timeout', 'empty', 'network', 'unknown'];

const isInt = Number.isInteger;
function assertCents(c, what) {
  if (!isInt(c)) throw new GatewayError('BAD_PAYLOAD', `${what || '金额'}必须是整数分：${c}`);
  return c;
}
/** 整数分 → '123.40'（纯整数运算，等价 2.1 的 Number(n).toFixed(2)） */
function centsToStr(c) {
  assertCents(c);
  const a = Math.abs(c);
  return (c < 0 ? '-' : '') + Math.floor(a / 100) + '.' + String(a % 100).padStart(2, '0');
}
/** 整数分 → 与 2.1 String(Number) 一致的数字串：185 / 185.5 / -10843.94 */
function centsToNumStr(c) {
  const s = centsToStr(c);
  return s.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}
/** 元（2.1 报文里的浮点）→ 整数分，只用于读取 2.1 留存报文做比对 */
const yuanToCents = y => (y == null || y === '' ? null : Math.round(Number(y) * 100));

/** 规范化 JSON（键排序），保证同一业务意图哈希稳定 */
function canonical(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
/** 请求哈希：只对业务意图（target + action + payload）求哈希；时间戳等易变字段不在 payload 里 */
const intentHash = (target, action, payload) => sha256(canonical([target, action, payload]));

const SH_OFFSET_MS = 8 * 3600 * 1000;   // Asia/Shanghai 无夏令时
const pad = (n, w = 2) => String(n).padStart(w, '0');
/** 毫秒 → 上海本地时间 'YYYY-MM-DD HH:mm:ss' */
function shText(ms) {
  const d = new Date(ms + SH_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
/** 毫秒 → 'YYYY-MM-DDTHH:mm:ss.SSS+0800'（修复 2.1 把 UTC 直接标 +0800 的时区错，审计 7.8） */
function shIso(ms) {
  const d = new Date(ms + SH_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}+0800`;
}

const realClock = { now: () => Date.now() };
const realSleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = { GatewayError, AdapterError, assertCents, centsToStr, centsToNumStr, yuanToCents, canonical, sha256, intentHash, shText, shIso, realClock, realSleep };
