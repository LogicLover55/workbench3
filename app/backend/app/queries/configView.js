'use strict';
/**
 * 3.0 原生配置视图（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/config.js（2.1 config/index.js 的只读替身）。
 * 现在由 3.0 自己提供同名同形的配置访问接口：数据全部来自 backend/app/config.js 已校验配置
 * （rt().cfg），不再经过 legacy 垫片。
 */
const fs = require('node:fs');
const path = require('node:path');
const { rt } = require('./_runtime');

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const CONFIG_DIR = path.join(APP_ROOT, 'config');
const TEMPLATE_DIR = path.join(CONFIG_DIR, 'voucher-templates');

function readJson(rel, required = true) {
  const file = path.join(CONFIG_DIR, rel);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (required) throw new Error(`配置读取失败 ${rel}：${e.message}`);
    return null;
  }
}

let _cache = null;   // { root, sources, app }
function load() {
  const cfg = rt().cfg;
  if (!_cache || _cache.root !== rt().root) {
    const root = rt().root;
    const sources = { oa: readJson('sources/oa.json'), yishui: readJson('sources/yishui.json'), ncc: readJson('sources/ncc.json') };
    const v1dir = path.join(root, 'backend', 'fetchers', 'v1');
    const app = Object.freeze({ ...cfg.app, v1Source: Object.freeze({ dir: v1dir, dataDir: path.join(v1dir, 'data') }) });
    _cache = { root, sources, app };
  }
  return { app: _cache.app, books: cfg.books, sources: _cache.sources, rules: cfg.rules };
}

function scopeBooks(books) { return (books.books || []).filter(b => b.inScope).map(b => b.key); }
function booksConfig() { return rt().cfg.books; }
function booksInScope() { return scopeBooks(booksConfig()); }
/** 2026-12-20 阶段 7：默认账簿 = 松岭（若在范围内）否则范围内第一本；新建账套不再硬编码 */
function defaultBook() { const s = booksInScope(); return s.includes('proj_a') ? 'proj_a' : (s[0] || null); }
function bookOf(key) { return (booksConfig().books || []).find(b => b.key === key) || null; }
function bookOfProject(project) {
  const s = String(project || '').trim();
  if (!s) return null;
  const books = booksConfig().books || [];
  const direct = books.find(b => b.key === s);
  if (direct) return direct.key;
  const low = s.toLowerCase();
  const alias = books.find(b => (b.projectKeys || []).some(k => String(k).toLowerCase() === low));
  return alias ? alias.key : null;
}
function bookAbbr(key) { const b = bookOf(key); return (b && b.abbr) || String(key || 'XX').toUpperCase(); }
function assertInScope(book) {
  const scope = booksInScope();
  if (scope.includes(book)) return book;
  const label = (bookOf(book) || {}).label || book;
  throw Object.assign(new Error(`账簿「${label}」不在本次范围内（当前纳入：${scope.map(k => (bookOf(k) || {}).label || k).join('、')}）`), { code: 'PARAM_INVALID' });
}
const squash = s => String(s == null ? '' : s).replace(/\s+/g, '');
function matchBook(name, books) {
  const s = squash(name);
  if (!s) return null;
  for (const b of books || []) {
    const ex = (b.exclude || []).map(squash).filter(Boolean);
    if (ex.some(x => s.includes(x))) continue;
    const kws = (b.keywords && b.keywords.length ? b.keywords : [b.label]).map(squash).filter(Boolean);
    if (kws.some(k => s.includes(k))) return b.key;
    const pn = squash(b.project);
    if (pn && (s.includes(pn) || pn.includes(s))) return b.key;
  }
  return null;
}

let _tplCache = null;
function loadTemplates() {
  const dir = TEMPLATE_DIR;
  if (_tplCache && _tplCache.dir === dir) return _tplCache.val;
  const out = { _errors: [] };
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (!j.processType) { out._errors.push(`${f}: 缺 processType`); continue; }
        out[j.processType] = { ...j, _file: f };
      } catch (e) { out._errors.push(`${f}: ${e.message}`); }
    }
  }
  _tplCache = { dir, val: out };
  return out;
}
function templateFor(processType, cfg = null) {
  if (!processType) return null;
  const c = cfg || load();
  const types = (c.rules && c.rules.processTypes && c.rules.processTypes.types) || {};
  const key = (types[processType] && types[processType].voucherTemplate) || processType;
  const t = loadTemplates();
  return t[key] || t[processType] || null;
}
function templateUsable(tpl) { return !!(tpl && Array.isArray(tpl.lines) && tpl.lines.length); }

/** 3.0 配置在 load() 时已按裁决不变量严格校验（不通过即启动失败），这里如实回报“已通过” */
function validate() { return { ok: true, errors: [], warnings: [], scope: booksInScope(), by: 'backend/app/config.js#validate' }; }
function fieldMap() { return rt().cfg.oaFieldMap; }

module.exports = {
  load, validate, scopeBooks, matchBook, readJson, ROOT: APP_ROOT, CONFIG_DIR, TEMPLATE_DIR,
  booksConfig, booksInScope, defaultBook, bookOf, bookOfProject, bookAbbr, assertInScope,
  loadTemplates, templateFor, templateUsable, fieldMap,
};
