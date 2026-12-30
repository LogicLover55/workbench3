'use strict';
/**
 * P7 业务路由登记表（2026-12-02 新建）：把 2.1 的业务 POST 路径接到已注册的外部写动作 / 只读查询上。
 *
 * 与 localwrite 的分界（重要，审计按这条核对）：
 *   localwrite/*  = 只改 3.0 自己 SQLite 业务表，不连外部系统（网关不参与）
 *   p7/*          = 会产生外部系统访问（读或写），写入必须经 gateway/runtime → gateway/catalog 的动作
 * 两张表都用 `method + route.path` 精确匹配（route.path 是 routes.js 里的带 :param 模式串），
 * 与 backend/localwrite/index.js 的做法一致，避免出现第二套"谁是权威"的匹配规则。
 *
 * 登记顺序即执行顺序（无重叠路径）：dispatch 先查 localwrite、再查本表，都不命中才走 writeDenied。
 */
const rewrite = require('./rewrite');
const draftPreview = require('./draft_preview');
const lookup = require('./lookup');
const refreshYishui = require('./refresh_yishui');
const refreshLines = require('./refresh_lines');

const TABLE = [
  // #7 重新回写易税（多步，网关已有 yishui:rewrite）
  ['POST', '/api/vouchers/:id/rewrite', rewrite.rewrite],
  // 2026-12-15：批量重新回写（凭证列表勾选多张，逐张走同一条五步流程，结果合并到一个面板）
  ['POST', '/api/v3/vouchers/rewrite-batch', rewrite.rewriteBatch],
  // #6 生成预检（autoDeduction 默认触发易税算抵扣，可显式关闭）
  ['POST', '/api/vouchers/drafts/preview', draftPreview.previewDrafts],
  // #5 按票号查易税全字段（纯读，不落 outbox）
  ['POST', '/api/invoices/yishui-lookup', lookup.lookup],
  // #8 刷新易税现值（读易税、写本地 yishui_invoice_line）
  ['POST', '/api/vouchers/:id/refresh-yishui', refreshYishui.refreshYishui],
  // #9 从 NCC 刷新分录（按本地凭证取 book/period/no）
  ['POST', '/api/vouchers/:id/refresh-lines', refreshLines.refreshLines],
  // #13 从 NCC 刷新分录（参数取请求体；实际单张，"批量"是 2.1 的误导标签）
  ['POST', '/api/settings/refresh-voucher-lines', refreshLines.refreshVoucherLinesByParams],
  // 2026-12-14（用户第 1 条）：「重拉本月」——按期间把本地全部凭证逐张走 doRefresh（与单张刷新同一套校验）
  ['POST', '/api/v3/vouchers/refresh-period', refreshLines.refreshPeriod],
];

function find(method, routePath) {
  const hit = TABLE.find(([m, p]) => m === method && p === routePath);
  return hit ? hit[2] : null;
}
function has(method, routePath) { return !!find(method, routePath); }
async function handle(method, routePath, ctx) {
  const fn = find(method, routePath);
  if (!fn) throw Object.assign(new Error(`P7 路由未登记：${method} ${routePath}`), { code: 'NOT_IMPLEMENTED' });
  return fn(ctx);
}
const paths = () => TABLE.map(([m, p]) => `${m} ${p}`);

module.exports = { has, handle, paths, _internal: { TABLE } };
