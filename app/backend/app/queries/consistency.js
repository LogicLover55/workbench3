'use strict';
/**
 * 一致性质检明细（2026-12-17）：给前端「查看明细」面板用的只读查询。
 * 直接复用 tools/consistency_check.js#runCheck（只读连接重算 vs 库内派生），本文件不写库、不缓存。
 * samples 默认放宽到 500（告警落盘的 detail 只留 5 条样本，明细面板要看全量）。
 */
function report(opt = {}) {
  const n = Number(opt && opt.samples);
  const samples = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 2000) : 500;
  return require('../../../tools/consistency_check').runCheck({ samples });
}

module.exports = { report };
