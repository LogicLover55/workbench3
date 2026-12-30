'use strict';
/**
 * 3.0 原生状态服务适配（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/statusService.js。
 * 转到 3.0 statusModel（P2 规则）；recalc 支持按 docIds 增量落库（localwrite/sync.js）。
 */
const sm = require('../statusModel');
const cfg21 = require('./config');
const { ReadOnlyViolation } = require('../../../repo/readRepo');
const { rt } = require('../_runtime');

module.exports = {
  buildContexts(opt = {}) { return { cfg: cfg21.load(), list: sm.buildContexts(opt).list }; },
  refreshPage(opt = {}) { return sm.refreshPage(opt); },
  explain: sm.explain,
  explainDoc(docId) { const c = sm.ctxOf(docId); return c ? sm.explain(c) : []; },
  recalc(opt = {}) {
    if (opt.apply) {
      const ids = Array.isArray(opt.docIds) ? opt.docIds : [];
      if (!ids.length) {
        throw new ReadOnlyViolation('3.0 只支持按 docIds 增量重算：apply:true 必须提供 docIds（不支持全量模式）');
      }
      return require('../../../localwrite/sync').recalc({
        docIds: ids, apply: true, resolveExceptions: opt.resolveExceptions,
      });
    }
    return sm.recalcPreview(opt);
  },
  get DERIVABLE_TYPES() { return rt().R.exceptions.derivable; },
};
