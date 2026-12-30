'use strict';
/**
 * 悬挂写入一键回读核实（2026-12-20，阶段 0 · A3）
 *
 * 只做转发：真正的回读由网关实例（backend/gateway/index.js#resolveStuck）完成，
 * 那里有适配器、租约、状态机与本地落库钩子。本模块负责：
 *   - 测试进程直接拒绝（不连外部系统）；
 *   - 网关未启用时明确报错（不假装成功）；
 *   - 把网关错误转成统一错误码。
 */
const runtime = require('./runtime');

async function readback(id) {
  runtime.assertNoExternal();
  const gw = runtime.gateway();
  if (!gw) throw runtime.err('LIVE_DISABLED', '外部写网关未启用（当前不是可写模式），无法回读核实');
  if (typeof gw.resolveStuck !== 'function') throw runtime.err('NOT_IMPLEMENTED', '当前网关版本不支持回读核实');
  try {
    return await gw.resolveStuck(Number(id));
  } catch (e) {
    if (e && e.code && !e.http) e.http = (e.code === 'NOT_FOUND' ? 404 : 409);
    throw e;
  }
}

module.exports = { readback };
