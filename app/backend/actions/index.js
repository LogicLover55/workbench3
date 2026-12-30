'use strict';
/**
 * 声明式动作注册表（2026-12-16，收口第一步：从三张手抄表收成一份定义）。
 *
 * 背景（审计结论）：此前新增一个动作要在 routes.js / localwrite/index.js / tests/api/auth.test.js /
 * tests/api/write403.test.js 四处各抄一遍，漏一处不是报错而是「跑测试变成真实外部写」或「点了 404」。
 * 本表让一个动作只定义一次：{id, method, path, kind, target, desc, v3, handler}，
 *   - routes.js            : route(id) 在原位置原地展开为路由行（ROUTES / ROUTES_V3 各自顺序不变）
 *   - localwrite/index.js  : localTableEntries() 生成处理函数行（TABLE）
 *   - 守卫测试（tests/api/actions_registry.test.js）：id / method+path 全局唯一、声明与生成结果双向对账、
 *                          孤儿处理函数 / 重复登记 / 未接管的 target=wb 写路由必须显式列在债务白名单里。
 *
 * kind 约定：
 *   read     GET 只读查询，handler 即 query 函数（生成 {h} 路由描述，与 routes.js#g 同形）
 *   local    非 GET，只写 3.0 本地 SQLite（target 固定 'wb'，由 localwrite 通用分流调用 handler）
 *   external 非 GET，经外部写网关（target 为 ncc / yishui / oa；本表只登记路由，网关动作见 gateway/catalog）
 *   ops      本机运维（不改业务库）
 * 2026-12-16 第二批已迁移全部本地写动作（53 条，按领域拆到 actions/<domain>.js）。
 * 未迁移的只剩 6 条 dispatch 专项接管的「归属可见」行（target 非 wb）与外部写路由（ncc/yishui/oa）。
 *
 * 新增动作请只加在 backend/actions/<domain>.js，不要再回 routes.js / localwrite/index.js 手抄。
 */
const { err } = require('../localwrite/_core');

// 2026-12-16 第二批：按领域拆分 actions/<domain>.js（聚合器保持导出面不变，只新增 route(id)）。
const DOMAIN_FILES = ['oa', 'pending', 'invoices', 'reimb', 'transfer', 'vouchers', 'settings', 'tax', 'auto', 'ops', 'health', 'consistency', 'nccseq', 'project', 'dashboard', 'calibers', 'hints', 'opslog', 'closing'];
const ACTIONS = [];
for (const f of DOMAIN_FILES) {
  const list = require(`./${f}`);
  if (!Array.isArray(list)) throw new Error(`actions/${f}.js 必须导出动作数组`);
  ACTIONS.push(...list);
}

const KINDS = new Set(['read', 'local', 'external', 'ops']);

/** 静态校验（不抛错，返回问题列表；测试断言为空，运行时由调用方决定） */
function validate(list = ACTIONS) {
  const errs = [];
  const ids = new Set(); const keys = new Set();
  for (const a of list) {
    const tag = (a && a.id) || (a && a.path) || JSON.stringify(a);
    if (!a || typeof a !== 'object') { errs.push(`动作定义不是对象：${tag}`); continue; }
    if (!a.id || typeof a.id !== 'string') errs.push(`缺少 id：${tag}`);
    else if (ids.has(a.id)) errs.push(`id 重复：${a.id}`); else ids.add(a.id);
    if (!a.method || !a.path) errs.push(`缺少 method/path：${tag}`);
    else {
      const k = `${a.method} ${a.path}`;
      if (keys.has(k)) errs.push(`method+path 重复：${k}`); else keys.add(k);
    }
    if (!KINDS.has(a.kind)) { errs.push(`kind 非法：${tag} → ${a.kind}`); continue; }
    if (a.kind === 'read') {
      if (a.method !== 'GET') errs.push(`read 动作必须是 GET：${tag}`);
      if (typeof a.handler !== 'function') errs.push(`read 动作缺 handler：${tag}`);
    } else if (a.kind === 'ops') {
      // 2026-12-16 第三步：ops = dispatch 专项接管（可 GET 可写，handler 由 dispatch 统一调、gate 为假时不接管）
      if (!a.desc) errs.push(`ops 动作缺 desc：${tag}`);
      if (typeof a.handler !== 'function') errs.push(`ops 动作缺 handler：${tag}`);
      if (a.gate != null && typeof a.gate !== 'function') errs.push(`ops.gate 必须是函数：${tag}`);
    } else {
      if (a.method === 'GET') errs.push(`${a.kind} 动作不能是 GET：${tag}`);
      if (!a.desc) errs.push(`${a.kind} 动作缺 desc：${tag}`);
    }
    if (a.kind === 'local') {
      if (typeof a.handler !== 'function') errs.push(`local 动作缺 handler：${tag}`);
      if ((a.target || 'wb') !== 'wb') errs.push(`local 动作 target 必须是 wb：${tag}`);
    }
    if (a.kind === 'external' && (!a.target || a.target === 'wb')) errs.push(`external 动作 target 必须是外部系统：${tag}`);
    if (a.uiOnly != null && typeof a.uiOnly !== 'boolean') errs.push(`uiOnly 必须是布尔：${tag}`);
  }
  return errs;
}

/** 动作 → routes.js 路由行 [method, path, spec]（read 生成 {h}，写类生成 {target,desc}，与既有 routes 同形） */
function routeEntry(a) {
  if (a.kind === 'read') return [a.method, a.path, { h: a.handler }];
  if (a.kind === 'ops') {
    // ops 的实际处理在 dispatch 统一查表；GET 行的 {h} 只是占位（与迁移前 g(() => null, null, note) 同形）
    if (a.method === 'GET') return [a.method, a.path, { h: () => null, side21: null, note: a.desc || a.id }];
    const spec = { target: a.target || 'wb', desc: a.desc || a.id };
    if (a.recalc) spec.recalc = true;
    return [a.method, a.path, spec];
  }
  return [a.method, a.path, { target: a.target || 'wb', desc: a.desc || a.id }];
}
function routeEntriesV3() { return ACTIONS.filter(a => a.v3).map(routeEntry); }
function routeEntriesLegacy() { return ACTIONS.filter(a => !a.v3).map(routeEntry); }

/** 动作 → localwrite/index.js#TABLE 行 [method, path, handler]（只含 kind='local'；uiOnly 在此统一加闸门） */
function localEntry(a) {
  let handler = a.handler;
  if (a.uiOnly) {
    const fn = a.handler;
    handler = (ctx) => {
      if (!ctx || !ctx.body || ctx.body.trigger !== 'ui') throw err('FORBIDDEN', `${a.id} 需要 body.trigger='ui'`);
      return fn(ctx);
    };
  }
  return [a.method, a.path, handler];
}
function localTableEntries() { return ACTIONS.filter(a => a.kind === 'local').map(localEntry); }

function byId(id) { return ACTIONS.find(a => a.id === id) || null; }

/** ops 表查找：按 method + routes.js 的路径模式（带 :param，与 localwrite.has 同口径）命中 */
function matchOps(method, routePath) {
  return ACTIONS.find(a => a.kind === 'ops' && a.method === method && a.path === routePath) || null;
}

/** routes.js 原地引用：actions.route('oa.setAmount') → [method, path, spec]（找不到 id 直接抛，避免静默缺路由） */
function route(id) {
  const a = byId(id);
  if (!a) throw err('INTERNAL', `动作注册表无此 id：${id}`);
  return routeEntry(a);
}

module.exports = { ACTIONS, validate, routeEntry, routeEntriesV3, routeEntriesLegacy, route, localEntry, localTableEntries, byId, matchOps };
