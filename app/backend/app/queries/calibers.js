'use strict';
/**
 * 口径说明（2026-12-20 阶段 5）—— 只读 config/rules/calibers.json：
 *   list({q, scope})  列表 + 搜索 + 按范围分组统计
 *   get(id)           单条（供就地「?」抽屉）
 *   markdown({q,scope}) 离线导出 Markdown（GET /api/meta/calibers.md 直接下发）
 * 口径字典是纯文档资产，本文件不写库、不联网。
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', '..', 'config', 'rules', 'calibers.json');

const err = (code, message) => { const e = new Error(message); e.code = code; return e; };

function loadAll() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch (e) { throw err('INTERNAL', '口径字典读取失败：' + (e && e.message)); }
  const calibers = Array.isArray(raw.calibers) ? raw.calibers : [];
  return { version: raw.version || '', generated: raw.generated || '', note: raw.note || '', decisions: Array.isArray(raw.decisions) ? raw.decisions : [], calibers };
}

function norm(s) { return String(s == null ? '' : s).toLowerCase(); }

function haystack(c) {
  return [
    c.id, c.name, c.scope, c.rule, c.target,
    c.sample && c.sample.input, c.sample && c.sample.expect, c.source,
  ].filter(Boolean).join(' ').toLowerCase();
}

function matchTokens(c, tokens) {
  if (!tokens.length) return true;
  const h = haystack(c);
  return tokens.every(t => h.includes(t));
}

function list(q = {}) {
  const all = loadAll();
  const scopeFilter = String(q.scope || '').trim();
  const tokens = norm(q.q).split(/\s+/).filter(Boolean);
  const items = all.calibers.filter(c => (!scopeFilter || c.scope === scopeFilter) && matchTokens(c, tokens));
  const byScope = new Map();
  for (const c of all.calibers) {
    const k = c.scope || '其他';
    byScope.set(k, (byScope.get(k) || 0) + 1);
  }
  const scopes = [...byScope.entries()].map(([scope, count]) => ({ scope, count }));
  return {
    version: all.version,
    generated: all.generated,
    note: all.note,
    decisions: all.decisions,
    total: items.length,
    allTotal: all.calibers.length,
    scopes,
    items,
  };
}

function get(id) {
  const key = String(id || '').trim().toUpperCase();
  const all = loadAll();
  const hit = all.calibers.find(c => String(c.id || '').toUpperCase() === key);
  if (!hit) throw err('NOT_FOUND', `口径字典里没有 ${id || '（空）'}（共 ${all.calibers.length} 条）`);
  return { version: all.version, generated: all.generated, item: hit };
}

function markdown(q = {}) {
  const data = list(q);
  const lines = [];
  lines.push('# 口径说明');
  lines.push('');
  lines.push(`> 版本 ${data.version} · 生成日期 ${data.generated} · 本次导出 ${data.total} 条（全部 ${data.allTotal} 条）`);
  if (data.note) { lines.push('>'); lines.push('> ' + data.note); }
  if (data.decisions.length) {
    lines.push('');
    lines.push('## 已定口径');
    for (const d of data.decisions) lines.push(`- ${d.date || ''} ${d.by || ''}：${d.text || ''}`);
  }
  const groups = new Map();
  for (const c of data.items) {
    const k = c.scope || '其他';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  for (const [scope, arr] of groups) {
    lines.push('');
    lines.push(`## ${scope}`);
    for (const c of arr) {
      lines.push('');
      lines.push(`### ${c.id} ${c.name}`);
      lines.push(`- 口径：${c.rule || ''}`);
      if (c.target) lines.push(`- 目标口径：${c.target}`);
      if (c.sample) lines.push(`- 例子：${c.sample.input || ''} → ${c.sample.expect || ''}`);
      if (c.source) lines.push(`- 来源：${c.source}`);
    }
  }
  return lines.join('\n') + '\n';
}

module.exports = { list, get, markdown, loadAll, FILE };
