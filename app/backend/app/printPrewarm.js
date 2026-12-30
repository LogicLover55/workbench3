'use strict';
/**
 * 审批视图打印预热（2026-12-25 提速）：
 * OA 单据列表加载时（backend/api/p4/lists.js#list → oa-docs）把当前页可打印的五类单据丢进后台队列，
 * 逐张调 oaPrint.warmDoc（tools/oa_print_view.js --warm=1 生成并写本地 PDF 缓存）；用户随后点「打印」直接命中缓存（~20ms）。
 * 规则（config/rules/oa-print.json#prewarm）：
 *   - 只在生产库启用（设置了 WB3_DB 的测试/临时库、node:test 上下文不预热），且 prewarm.enabled / cache.enabled 为真；
 *   - 每页最多预热 maxPerPage 张；已排队或已有缓存的跳过；
 *   - 用户打印优先：oaPrint.userBusy() 时暂停；用户点击正在预热的单会等它落缓存，点别的单会打断预热（oa_print.js#obtainPdf）；
 *   - 预热失败（如 OA 会话失效）退避 failureBackoffMs，期间不再重试，避免反复空跑；
 *   - 每 60 秒顺带调 oaPrint.sweepHeadless 关闭空闲的无头 Chrome。
 */
const oaPrint = require('../localwrite/oa_print');

const queue = [];
const queued = new Set();
let running = false;
let failUntil = 0;
let sweeper = null;
let enabledOverride = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function _setEnabledForTest(v) { enabledOverride = v == null ? null : !!v; }
function enabled() {
  if (enabledOverride != null) return enabledOverride;
  if (process.env.WB3_DB || process.env.NODE_TEST_CONTEXT) return false;   // 测试/临时库不预热（含直接跑 API 的用例）
  try {
    const R = oaPrint.rules();
    return !!(R.prewarm && R.prewarm.enabled !== false && R.cache && R.cache.enabled !== false);
  } catch (e) { return false; }
}
function ensureSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => { try { oaPrint.sweepHeadless(); } catch (e) { /* ignore */ } }, 60000);
  if (typeof sweeper.unref === 'function') sweeper.unref();
}

/** 纯筛选：从列表行里挑出可预热的主键（去重、过滤类型、跳过已排队/已有缓存、受 maxPerPage 限制） */
function pickIds(items, opts) {
  const types = (opts && opts.docTypes) || [];
  const max = Number(opts && opts.maxPerPage) || 6;
  const hasCache = (opts && opts.hasCache) || (() => false);
  const seen = (opts && opts.seen) || new Set();
  const picked = new Set();
  const out = [];
  for (const it of items || []) {
    if (out.length >= max) break;
    const id = Number(it && (it.oaId != null ? it.oaId : it.id));
    if (!Number.isInteger(id) || id <= 0) continue;
    if (seen.has(id) || picked.has(id)) continue;
    const pt = it && (it.processType || it.process_type);
    if (types.length && !types.includes(pt)) continue;
    if (hasCache(id)) continue;
    picked.add(id);
    out.push(id);
  }
  return out;
}

/** 列表加载时调用：把可打印单据排进预热队列（立即返回，不阻塞列表） */
function kick(items) {
  if (!enabled()) return 0;
  ensureSweeper();
  let R;
  try { R = oaPrint.rules(); } catch (e) { return 0; }
  if (Date.now() < failUntil) return 0;
  const ids = pickIds(items, {
    docTypes: R.docTypes || [], maxPerPage: Number(R.prewarm && R.prewarm.maxPerPage) || 6,
    hasCache: (id) => oaPrint.cacheHitOf(id), seen: queued,
  });
  for (const id of ids) { queued.add(id); queue.push(id); }
  if (queue.length) run();
  return ids.length;
}

async function run() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      if (!enabled()) { queue.length = 0; queued.clear(); break; }
      if (Date.now() < failUntil) { queue.length = 0; queued.clear(); break; }
      if (oaPrint.userBusy()) { await sleep(200); continue; }
      const id = queue.shift();
      let r = null;
      try { r = await oaPrint.warmDoc(id); } catch (e) { r = { ok: false, failed: true, error: (e && e.message) || String(e) }; }
      if (r && r.skipped) {
        if (r.drop) { queued.delete(id); continue; }   // 单据已不存在/类型不可打印：丢弃，避免空转
        // 用户正在打印或锁被占用：留在队首稍后重试（不丢，也不重复入队）
        queue.unshift(id);
        await sleep(400);
        continue;
      }
      queued.delete(id);
      if (r && r.failed) {
        let backoff = 300000;
        try { const R = oaPrint.rules(); backoff = Number(R.prewarm && R.prewarm.failureBackoffMs) || backoff; } catch (e) { /* ignore */ }
        failUntil = Date.now() + backoff;
        queue.length = 0; queued.clear();
        break;
      }
      await sleep(10);
    }
  } finally {
    running = false;
  }
}

function _pendingForTest() { return queue.slice(); }
function _resetForTest() { queue.length = 0; queued.clear(); failUntil = 0; }

module.exports = { kick, pickIds, enabled, _setEnabledForTest, _pendingForTest, _resetForTest };
