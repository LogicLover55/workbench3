'use strict';
/**
 * 动作定义 · 派生状态一致性质检与修复（backend/actions，2026-12-17）
 *   GET  /api/v3/consistency          只读：完整漂移明细（按 5 类分组）
 *   POST /api/v3/consistency/repair   本地写：body.apply=true 才真修
 *       复用 tools/repair_drift.js（备份 → 重算落库 → 复检 → operation_log 留痕），默认只列不写。
 */
module.exports = [
  {
    id: 'consistency.check', method: 'GET', path: '/api/v3/consistency',
    kind: 'read', v3: true,
    desc: '一致性质检明细：库内派生状态 vs 按最新事实重算（只读，返回全部漂移项）',
    handler: (ctx) => require('../app/queries/consistency').report((ctx && ctx.query) || {}),
  },
  {
    id: 'consistency.repair', method: 'POST', path: '/api/v3/consistency/repair',
    kind: 'local', target: 'wb', v3: true,
    desc: '修复数据不一致',
    handler: (ctx) => {
      const b = (ctx && ctx.body) || {};
      const tool = require('../../tools/repair_drift');
      if (b.apply !== true) return tool.plan();
      const r = tool.apply();
      if (r && r.error) return r;
      const a = (r.after && r.after.counts) || null;
      return {
        ok: !!r.ok, fixed: r.fixed || 0, docIds: r.docIds || [], backup: r.backup || null,
        driftCount: r.driftCount, beforeCounts: (r.before && r.before.counts) || null, afterCounts: a,
        afterDrift: a ? Object.values(a).reduce((x, y) => x + y, 0) : null,
        recalc: r.recalc || null, unresolved: r.unresolved || [], error: r.error || null,
      };
    },
  },
];
