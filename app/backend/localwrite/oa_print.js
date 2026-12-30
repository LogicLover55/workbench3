'use strict';
/**
 * 审批视图打印（凭证附件用） 2026-12-25 新建
 *
 * 用户口径（2026-12-24）：
 *   OA 流程「单据」列表里把原来的「归类」列换成「打印视图」：借款、内部资金转账、付款、收工程款、开票
 *   五类单据点一下就把审批后的视图导出成 PDF（凭证附件用）。纸张固定 241×139.7mm 横向（与凭证纸、发票一致）；
 *   借款 / 内部资金转账 / 收工程款 / 付款 缩放为一张；开票申请表明细 ≤5 行缩放为一张、>5 行允许多张；
 *   用无头 Chrome 生成，不占用用户正在使用的 9222 浏览器。
 *
 * 执行链：校验单据（oa_document 按主键取 fd_id / doc_no / process_type）→ 先查本地 PDF 缓存
 *   （data/oa_print_cache，键 = 口径版本+fdId+模板+单据戳 source_hash/source_updated_at/updated_at，默认 24h）
 *   → 命中直接换票据返回（毫秒级）；未命中 spawn tools/oa_print_view.js（无头 Chrome 9333：静默读 9222 Cookie
 *   → 直连打印页 URL 带模板 id（失败回退视图页点打印流程）→ 打印媒体下二分缩放导出 PDF）→ 读回 RESULT_JSON
 *   → 写缓存 → 写一条操作日志 → 交付文件：默认以 __file 附件下发（dispatch 读入内存后删临时文件）；
 *     带 ticket=1（前端「打印」用）则把 PDF 放进内存票据（backend/app/printTickets.js），返回 /print-file/<ticket>，
 *     弹窗跳到该地址用浏览器 PDF 查看器打开并调起打印对话框（不下载文件）。
 *
 * 2026-12-25 提速（目标：生成耗时降两个数量级）：
 *   - 缓存：同单据重复点击 / 列表预热过的单据直接命中缓存（~20ms 返回票据，不再启无头 Chrome）；
 *   - 预热：backend/app/printPrewarm.js 在 OA 列表加载时按页后台生成（--warm=1）；用户点击优先：
 *     正在预热的正是这张单就等它落缓存，预热的是别的单就打断预热进程（warmRun.abort）立刻让路；
 *   - 无头 Chrome 常驻复用（工具跑完不再杀），空闲超过 headless.idleCloseMs 由 sweepHeadless 关闭。
 *
 * 口径参数全部在 config/rules/oa-print.json（纸张 / 缩放 / 模板名与模板 id / 付款子类前缀 / 开票行数阈值 / 缓存 / 预热 / 无头参数）。
 * 只读：不提交、不改 OA 任何数据；只写本工作台的操作日志与本地缓存。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');
const printTickets = require('../app/printTickets');

const APP = path.resolve(__dirname, '..', '..');
const RULE_FILE = path.join(APP, 'config', 'rules', 'oa-print.json');
const TOOL = path.join(APP, 'tools', 'oa_print_view.js');
const ERR_CODE_MAP = { BUSY: 'BUSY', SKIP: 'BUSY', BAD_ARGS: 'BAD_INPUT' };

let execImpl = execFile;
/** 供回归测试 mock 子进程（不真的启动无头 Chrome） */
function _setExecForTest(fn) { execImpl = fn || execFile; }
let cacheDirOverride = null;
/** 供回归测试把缓存指到临时目录（null=按口径配置） */
function _setCacheDirForTest(dir) { cacheDirOverride = dir || null; }

function rules() { return JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')); }

function runTool(args, timeoutMs, onChild) {
  return new Promise((resolve, reject) => {
    const child = execImpl(process.execPath, [TOOL, ...args], { cwd: APP, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (e, so, se) => {
        const out = String(so || '');
        const m = /RESULT_JSON=(\{[^\n]*\})\s*$/m.exec(out.trim());
        let res = null;
        if (m) { try { res = JSON.parse(m[1]); } catch (e2) { res = null; } }
        if (e && !res) return reject(err('INTERNAL', `生成打印视图失败：${String(se || out || e.message).trim().slice(-400)}`));
        if (e && e.killed) return reject(err('INTERNAL', '生成打印视图超时，请稍后重试'));
        resolve({ res, stdout: out, stderr: String(se || '') });
      });
    if (typeof onChild === 'function') { try { onChild(child); } catch (e) { /* ignore */ } }
  });
}

function safeName(s) { return String(s || '').replace(/[\\/:*?"<>|]/g, '_'); }

function readDoc(oaId) {
  const cfg = load();
  const rd = dbm.open(cfg, { write: false });
  try { return rd.prepare('SELECT id, fd_id, doc_no, process_type, title, source_hash, source_updated_at, updated_at FROM oa_document WHERE id = ?').get(oaId); }
  finally { try { rd.close(); } catch (e) { /* ignore */ } }
}

/** 按单据类型 + 单号前缀定打印模板名（与 tools/oa_print_view.js#resolveTemplate 同一口径，参数读 oa-print.json#templates / paymentKinds） */
function resolveTemplateOf(R, docType, docNo, override) {
  if (override) return override;
  const T = R.templates || {};
  if (docType === 'loan') return T.loan || null;
  if (docType === 'payment') {
    const no = String(docNo || '');
    const kind = (R.paymentKinds || []).find((k) => (k.docNoPrefixes || []).some((p) => no.startsWith(p)));
    return kind ? (T[kind.key] || null) : (T.paymentApply || null);
  }
  return null;
}

/* ── 本地 PDF 缓存 ──
 * 键：口径签名（version/纸张/缩放/开票阈值/模板名与 id/付款前缀）+ fdId + 类型 + 单号；
 * 失效：单据戳（source_hash/source_updated_at/updated_at）变化，或超过 cache.ttlHours（默认 24h）；
 * 位置：config/rules/oa-print.json#cache.dir（默认 data/oa_print_cache），?force=1 可跳过缓存强制重生成。 */
function ruleSig(R) {
  const pick = {
    version: R.version, docTypes: R.docTypes, paper: R.paper, scale: R.scale, invoice: R.invoice,
    templates: R.templates, templateIds: R.templateIds, paymentKinds: R.paymentKinds,
    nameSuffix: R.file && R.file.nameSuffix,
  };
  return crypto.createHash('sha1').update(JSON.stringify(pick)).digest('hex').slice(0, 10);
}
function docStampOf(doc) {
  return [doc.fd_id || '', doc.doc_no || '', doc.process_type || '', doc.source_hash || '', doc.source_updated_at || '', doc.updated_at || ''].join('|');
}
function cacheDirOf(R) { return cacheDirOverride || path.join(APP, (R.cache && R.cache.dir) || 'data/oa_print_cache'); }
function cachePaths(R, doc) {
  const dir = cacheDirOf(R);
  const key = crypto.createHash('sha1').update([ruleSig(R), doc.fd_id || '', doc.process_type || '', doc.doc_no || ''].join('|')).digest('hex').slice(0, 20);
  return { dir, pdf: path.join(dir, key + '.pdf'), meta: path.join(dir, key + '.json') };
}
function cacheGet(R, doc) {
  if (!R.cache || R.cache.enabled === false) return null;
  const c = cachePaths(R, doc);
  try {
    const meta = JSON.parse(fs.readFileSync(c.meta, 'utf8'));
    if (!meta || meta.stamp !== docStampOf(doc)) return null;
    const ttlMs = Number(R.cache.ttlHours || 24) * 3600 * 1000;
    if (!(ttlMs > 0) || Date.now() - Number(meta.at || 0) > ttlMs) return null;
    const buffer = fs.readFileSync(c.pdf);
    if (!buffer || buffer.length < 1000) return null;
    return { meta, buffer };
  } catch (e) { return null; }
}
function cachePut(R, doc, buffer, info) {
  if (!R.cache || R.cache.enabled === false) return null;
  const c = cachePaths(R, doc);
  fs.mkdirSync(c.dir, { recursive: true });
  const meta = {
    at: Date.now(), stamp: docStampOf(doc), ruleSig: ruleSig(R), fdId: doc.fd_id, docType: doc.process_type || null, docNo: doc.doc_no || null,
    template: (info && info.template) || null, pages: (info && info.pages) || null, scale: (info && info.scale) || null,
    rows: info && info.rows != null ? info.rows : null, mediaBox: (info && info.mediaBox) || '', bytes: buffer.length, genMs: (info && info.genMs) || null,
  };
  const tmp = `${c.pdf}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, c.pdf);
  fs.writeFileSync(c.meta, JSON.stringify(meta));
  return meta;
}
function _clearCache() {
  const dirs = cacheDirOverride ? [cacheDirOverride] : (() => { try { return [cacheDirOf(rules())]; } catch (e) { return []; } })();
  for (const d of dirs) {
    try { for (const f of fs.readdirSync(d)) { if (/\.(pdf|json|tmp)$/.test(f)) { try { fs.unlinkSync(path.join(d, f)); } catch (e) { /* ignore */ } } } } catch (e) { /* ignore */ }
  }
}
/** 这张单据当前是否有可用缓存（预热排队前快速判断，不启动任何子进程） */
function cacheHitOf(oaId) {
  try {
    const R = rules();
    if (!R.cache || R.cache.enabled === false) return false;
    const doc = readDoc(Number(oaId));
    if (!doc || !doc.fd_id) return false;
    return !!cacheGet(R, doc);
  } catch (e) { return false; }
}
function metaToRes(meta, bytes) {
  return { ok: true, pages: meta.pages, scale: meta.scale, template: meta.template || null, rows: meta.rows == null ? null : meta.rows, mediaBox: meta.mediaBox || '', bytes, ms: 0 };
}

/* ── 用户任务 / 预热任务协调 ── */
let activeUser = 0;          // 正在跑的用户打印子进程数
let warmRun = null;          // { oaId, promise, abort } 当前预热任务
function userBusy() { return activeUser > 0; }
function abortWarmRun() {
  if (!warmRun) return Promise.resolve();
  const r = warmRun;
  try { r.abort(); } catch (e) { /* ignore */ }
  return r.promise.catch(() => {}).then(() => {});
}
function clearWarmLock(R) {
  const file = path.join(path.resolve(APP, (R.file && R.file.lockDir) || 'data/oa_print'), 'print.lock');
  try {
    const body = fs.readFileSync(file, 'utf8');
    if (/\bwarm\b/.test(body)) fs.unlinkSync(file);
  } catch (e) { /* ignore */ }
}

/** 取 PDF：命中缓存直接返回；否则与预热协调后 spawn 工具生成并写缓存 */
async function obtainPdf(R, doc, opts) {
  const force = !!(opts && opts.force);
  if (!force) {
    const hit = cacheGet(R, doc);
    if (hit) return { res: metaToRes(hit.meta, hit.buffer.length), pdfBuf: hit.buffer, fromCache: true, out: null };
  }
  // 用户优先：预热的正是这张单 → 等它落缓存；预热的是别的单 → 打断预热立刻让路
  if (warmRun) {
    if (warmRun.oaId === doc.id) {
      await warmRun.promise.catch(() => {});
      if (!force) {
        const hit2 = cacheGet(R, doc);
        if (hit2) return { res: metaToRes(hit2.meta, hit2.buffer.length), pdfBuf: hit2.buffer, fromCache: true, out: null };
      }
    } else {
      await abortWarmRun();
    }
  }
  const stamp = now().replace(/[-: ]/g, '').slice(0, 14);
  const outDir = path.join(APP, R.file.outDir || 'tmp/oa_print_view');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `print_${stamp}_${doc.id}_${process.pid}.pdf`);
  const args = [`--fd-id=${doc.fd_id}`, `--doc-type=${doc.process_type || ''}`, `--doc-no=${doc.doc_no || ''}`, `--out=${out}`];
  const timeoutMs = (R.headless && R.headless.toolTimeoutMs) || 180000;
  activeUser++;
  let rr;
  try { rr = await runTool(args, timeoutMs); }
  finally { activeUser--; }
  const res = rr.res;
  if (!res || !res.ok) {
    try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch (e) { /* ignore */ }
    const code = ERR_CODE_MAP[res && res.code] || 'INTERNAL';
    const msg = (res && res.error) || '生成打印视图失败';
    throw err(code, `生成打印视图失败：${msg}`);
  }
  if (!fs.existsSync(out)) throw err('INTERNAL', '生成打印视图失败：脚本未产出 PDF 文件');
  const pdfBuf = fs.readFileSync(out);
  try {
    cachePut(R, doc, pdfBuf, { template: res.template || null, pages: res.pages, scale: res.scale, rows: res.rows == null ? null : res.rows, mediaBox: res.mediaBox || '', genMs: res.ms || null });
  } catch (e) { /* 缓存写失败不影响本次导出 */ }
  return { res, pdfBuf, fromCache: false, out };
}

/**
 * 后台预热一张单据（backend/app/printPrewarm.js 调用）：命中缓存/用户在用/已有预热 → 跳过，不抛错。
 * 返回 { ok:true, cached:true|false } 或 { ok:false, skipped:true } 或 { ok:false, failed:true, code, error }
 */
async function warmDoc(oaId) {
  const R = rules();
  if (!R.cache || R.cache.enabled === false) return { ok: false, skipped: true };
  if (!R.prewarm || R.prewarm.enabled === false) return { ok: false, skipped: true, drop: true };
  const doc = readDoc(Number(oaId));
  if (!doc || !doc.fd_id) return { ok: false, skipped: true, drop: true };
  const types = R.docTypes || [];
  if (types.length && !types.includes(doc.process_type)) return { ok: false, skipped: true, drop: true };
  if (cacheGet(R, doc)) return { ok: true, cached: true };
  if (activeUser > 0 || warmRun) return { ok: false, skipped: true };
  const stamp = now().replace(/[-: ]/g, '').slice(0, 14);
  const outDir = path.join(APP, R.file.outDir || 'tmp/oa_print_view');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `warm_${stamp}_${doc.id}_${process.pid}.pdf`);
  const args = [`--warm=1`, `--fd-id=${doc.fd_id}`, `--doc-type=${doc.process_type || ''}`, `--doc-no=${doc.doc_no || ''}`, `--out=${out}`];
  const timeoutMs = (R.headless && R.headless.toolTimeoutMs) || 180000;
  let child = null; let killed = false;
  const abort = () => { killed = true; try { if (child && typeof child.kill === 'function') child.kill(); } catch (e) { /* ignore */ } };
  const cleanupOut = () => { try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch (e) { /* ignore */ } };
  const promise = runTool(args, timeoutMs, (c) => { child = c; }).then(({ res }) => {
    if (killed) { cleanupOut(); return { ok: false, skipped: true }; }
    if (!res || !res.ok) {
      cleanupOut();
      if (res && res.code === 'SKIP') return { ok: false, skipped: true };
      return { ok: false, failed: true, code: (res && res.code) || 'INTERNAL', error: res && res.error };
    }
    if (!fs.existsSync(out)) return { ok: false, failed: true, code: 'NO_OUTPUT' };
    const buf = fs.readFileSync(out);
    cleanupOut();
    try {
      cachePut(R, doc, buf, { template: res.template || null, pages: res.pages, scale: res.scale, rows: res.rows == null ? null : res.rows, mediaBox: res.mediaBox || '', genMs: res.ms || null });
    } catch (e) { /* ignore */ }
    return { ok: true, cached: false };
  }).catch((e) => {
    cleanupOut();
    if (killed) return { ok: false, skipped: true };
    return { ok: false, failed: true, code: 'INTERNAL', error: (e && e.message) || String(e) };
  }).finally(() => {
    if (warmRun && warmRun.promise === promise) warmRun = null;
    if (killed) clearWarmLock(R);
  });
  warmRun = { oaId: doc.id, promise, abort };
  return promise;
}

/** 无头 Chrome 空闲关闭：工具启动时写 data/oa_print/headless.json（pid/lastUsedAt），超过 idleCloseMs 没再用就关掉 */
function sweepHeadless() {
  try {
    const R = rules();
    const H = R.headless || {};
    const idleMs = Number(H.idleCloseMs || 0);
    if (!(idleMs > 0)) return;
    const f = path.join(path.resolve(APP, (R.file && R.file.lockDir) || 'data/oa_print'), 'headless.json');
    if (!fs.existsSync(f)) return;
    const meta = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!meta || !meta.pid) return;
    if (Date.now() - Number(meta.lastUsedAt || 0) < idleMs) return;
    try { process.kill(meta.pid); } catch (e) { /* 已退出 */ }
    try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(path.join(path.dirname(f), 'print.lock')); } catch (e) { /* ignore */ }
  } catch (e) { /* ignore */ }
}

/**
 * 按给定单据对象执行打印（oa_document 行或 项目计息表头 → 同一套校验/缓存/票据/落盘逻辑）
 * @param {{id:number, fd_id:string, doc_no:string, process_type:string, title?:string, source_hash?:string, source_updated_at?:string, updated_at?:string}} doc
 * @param {{force?:boolean, ticket?:boolean, objectType?:string}} opt
 */
async function printViewDoc(doc, opt = {}) {
  const oaId = Number(doc && doc.id);
  const R = rules();
  if (!doc) throw err('DOC_NOT_FOUND', `找不到单据 #${oaId}`);
  if (!doc.fd_id) throw err('BAD_INPUT', `单据 ${doc.doc_no || ('#' + oaId)} 没有 OA 单据 id，无法打开审批视图`);
  const types = R.docTypes || [];
  if (types.length && !types.includes(doc.process_type)) throw err('BAD_INPUT', '这类单据暂不支持打印审批视图');
  const force = !!opt.force;
  const wantTicket = !!opt.ticket;
  const objectType = opt.objectType || 'oa_document';

  const got = await obtainPdf(R, doc, { force });
  const { res, pdfBuf, fromCache } = got;
  const bytes = pdfBuf.length;
  const summary = { docNo: doc.doc_no || null, pages: res.pages, scale: res.scale, template: res.template || null, rows: res.rows == null ? null : res.rows, bytes, cached: fromCache };

  try {
    withWriteTx((db) => {
      logOperation(db, { operationType: 'oa_print_view', objectType, objectId: doc.id, before: null, after: summary, operator: 'web' });
    });
  } catch (e) { /* 审计日志写失败不影响本次导出 */ }

  const label = (R.typeLabels || {})[doc.process_type] || '';
  const fileName = `${label ? label + '_' : ''}${safeName(doc.doc_no || oaId)}_${R.file.nameSuffix || 'print'}.pdf`;

  if (wantTicket) {
    try { if (got.out && fs.existsSync(got.out)) fs.unlinkSync(got.out); } catch (e) { /* 删不掉不影响本次打印 */ }
    const ticket = printTickets.put(pdfBuf, fileName);
    return {
      ok: true, oaId, url: `/print-file/${ticket}`, fileName, pages: res.pages, scale: res.scale,
      rows: summary.rows, template: summary.template, bytes, cached: fromCache,
    };
  }
  let out = got.out;
  if (!out) {
    const stamp = now().replace(/[-: ]/g, '').slice(0, 14);
    const outDir = path.join(APP, R.file.outDir || 'tmp/oa_print_view');
    fs.mkdirSync(outDir, { recursive: true });
    out = path.join(outDir, `print_${stamp}_${doc.id}_${process.pid}.pdf`);
    fs.writeFileSync(out, pdfBuf);
  }
  return {
    ok: true, pages: res.pages, scale: res.scale, rows: summary.rows, template: summary.template, bytes, cached: fromCache,
    __file: { path: out, contentType: 'application/pdf', fileName },
  };
}

/**
 * POST /api/oa/docs/:oaId/print-view
 * 两种交付形态：
 *   ① 默认（不带 ticket）：返回 __file（PDF 附件）由 dispatch 直接下发（下载/调试用）。
 *   ② ?ticket=1 或 body.ticket=true（前端「打印」用）：PDF 放进进程内存换随机票据，
 *      返回 { ok, url: '/print-file/<ticket>', fileName, ... }，弹窗跳到该地址用浏览器 PDF 查看器打开后调起打印对话框。
 */
async function printView({ params, query, body }) {
  const oaId = Number(params && params.oaId);
  if (!Number.isInteger(oaId) || oaId <= 0) throw err('BAD_INPUT', '缺少单据主键，无法打印审批视图');
  const doc = readDoc(oaId);
  if (!doc) throw err('DOC_NOT_FOUND', `找不到单据 #${oaId}`);
  const force = !!((query && (query.force === '1' || query.force === 'true')) || (body && body.force === true));
  const ticket = !!((query && (query.ticket === '1' || query.ticket === 'true')) || (body && body.ticket === true));
  return printViewDoc(doc, { force, ticket, objectType: 'oa_document' });
}

module.exports = {
  printView, printViewDoc, rules,
  resolveTemplate: (docType, docNo, override) => { const R = rules(); return resolveTemplateOf(R, docType, docNo, override); },
  cacheHitOf, warmDoc, userBusy, sweepHeadless,
  _setExecForTest, _setCacheDirForTest, _clearCache,
};
