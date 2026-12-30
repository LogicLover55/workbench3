'use strict';
/**
 * 本地写入路由表（2026-12-02 新建）：path → handler。
 * 刻意不用总 Map(name→fn) 的写法，直接按 method+path 精确匹配，避免和 routes.js 產生
 * 第二套「谁是权威」的歧义——匹配到的 path 必须与 backend/api/routes.js 里的 ROUTES 定义逐字一致。
 *
 * 2026-12-16 收口：53 条纯本地写动作已全部迁入 backend/actions/<domain>.js 声明式注册表，
 * 本表由 actions.localTableEntries() 同源生成；原先 6 条「归属可见」专项接管行（sync.daily /
 * transfer.refresh / reserve.refresh / reimb 三条）已随 dispatch 专项分支迁入 backend/actions/ops.js，
 * 不再在本表重复登记。新增动作请写到 backend/actions。
 */
const actions = require('../actions');

const TABLE = [
  ...actions.localTableEntries(),
];

function find(method, pathPattern) {
  const hit = TABLE.find(([m, p]) => m === method && p === pathPattern);
  return hit ? hit[2] : null;
}

/** route.path 是 routes.js 里登记的带 :param 模式串（而不是实际请求路径），match 时按它查表 */
function has(method, routePath) { return !!find(method, routePath); }

async function handle(method, routePath, { params, query, body }) {
  const fn = find(method, routePath);
  if (!fn) throw Object.assign(new Error(`本地写入未登记：${method} ${routePath}`), { code: 'NOT_IMPLEMENTED' });
  return fn({ params, query, body });
}

module.exports = { has, handle, TABLE };
