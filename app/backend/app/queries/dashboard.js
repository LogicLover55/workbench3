'use strict';
/**
 * 单项目驾驶舱只读查询（2026-12-20 阶段 4）—— 包装 board/metrics.js，取只读运行时连接。
 */
const { rt } = require('./_runtime');
const M = require('./board/metrics');

function project(q = {}) {
  const r = rt();
  return M.projectData(r.db, r.cfg, { book: String(q.book || '').trim(), asOf: q.asOf || null });
}

function compose(q = {}) {
  const r = rt();
  const book = String(q.book || '').trim();
  const metric = String(q.metric || '').trim();
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  if (!M.METRICS.includes(metric)) { const e = new Error(`未知指标：${metric || '（空）'}（可用：${M.METRICS.join(' / ')}）`); e.code = 'PARAM_INVALID'; throw e; }
  return M.compose(r.db, r.cfg, { book, metric, by: q.by || null, asOf: q.asOf || null });
}

module.exports = { project, compose };
