'use strict';
/**
 * 本机运维通道路由表（2026-12-02）
 *
 * 与 backend/localwrite/index.js 的区别：
 *   - localwrite：改 3.0 自己的 SQLite 业务表（写数据库、写审计）
 *   - ops（本目录）：改本机环境（子进程 / 文件），**不碰数据库、不碰外部业务系统**
 * 因此两者都不走 backend/gateway/（业务外部写网关），但语义不同，刻意分开放。
 *
 * 路由表结构与 localwrite/index.js 一致：path（routes.js 里登记的带 :param 模式串）→ handler。
 */
const nccSession = require('./ncc-session');

const TABLE = [
  ['POST', '/api/settings/ncc-session/refresh', nccSession.refresh],
];

function find(method, pathPattern) {
  const hit = TABLE.find(([m, p]) => m === method && p === pathPattern);
  return hit ? hit[2] : null;
}

function has(method, routePath) { return !!find(method, routePath); }

async function handle(method, routePath, { params, query, body } = {}) {
  const fn = find(method, routePath);
  if (!fn) throw Object.assign(new Error(`运维接口未登记：${method} ${routePath}`), { code: 'NOT_IMPLEMENTED' });
  return fn({ params, query, body });
}

module.exports = { has, handle, TABLE, sessionInfo: nccSession.sessionInfo };
