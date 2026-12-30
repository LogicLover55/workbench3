'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 哈希与稳定序列化：用于 source_hash（判断外部字段是否变化）与幂等去重
const crypto = require('node:crypto');

/** 稳定序列化：对象键排序，保证同一内容总得到同一字符串 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

/** sha1（取前 16 位足够做变更判定，节省存储） */
function sha1(v) {
  const s = typeof v === 'string' ? v : stableStringify(v);
  return crypto.createHash('sha1').update(s, 'utf8').digest('hex').slice(0, 16);
}

/** sha256（用于 schema 校验等需要强一致的场景） */function sha256(v) {
  const s = typeof v === 'string' ? v : stableStringify(v);
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * 按字段子集算哈希：只对指定外部字段取哈希，人工字段变化不影响结果。
 * 例：hashFields(row, ['title','amount','completed_at'])
 */
function hashFields(row, fields) {
  const sub = {};
  for (const f of fields) sub[f] = row[f] === undefined ? null : row[f];
  return sha1(sub);
}

/** 二进制内容哈希（附件去重/留证）；不要对 Buffer 用 sha1()，那会序列化整个字节数组 */
function sha1Buffer(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
}

module.exports = { stableStringify, sha1, sha256, sha1Buffer, hashFields };
