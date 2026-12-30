'use strict';
/**
 * 错误提示「怎么处理」（2026-12-20 阶段 6）—— 只读 config/fix-hints.json：
 *   all()      全部提示词典（前端启动时取一次存 app.fixHints）
 *   get(code)  单条（缺失的 code 返回 null，不抛错：缺条目只显示原报错文字）
 * 文件可直接删减条目，本模块不缓存、每次现读。
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', '..', 'config', 'fix-hints.json');

function load() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch (e) { const err = new Error('错误提示词典读取失败：' + (e && e.message)); err.code = 'INTERNAL'; throw err; }
  const hints = raw && raw.hints && typeof raw.hints === 'object' ? raw.hints : {};
  return { version: raw.version || '', generated: raw.generated || '', note: raw.note || '', hints };
}

function all() {
  const d = load();
  return { version: d.version, generated: d.generated, note: d.note, count: Object.keys(d.hints).length, hints: d.hints };
}

function get(code) {
  const key = String(code || '').trim();
  const d = load();
  const hint = Object.prototype.hasOwnProperty.call(d.hints, key) ? d.hints[key] : null;
  return { code: key, found: !!hint, hint };
}

module.exports = { all, get, load, FILE };
