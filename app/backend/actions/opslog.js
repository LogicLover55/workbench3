'use strict';
/** 动作定义 · 操作记录 / 模板改进榜（2026-12-21 B3 / B5 / C3，只读） */
module.exports = [
  {
    id: 'opsLog.recent', method: 'GET', path: '/api/v3/operation-log',
    kind: 'read', v3: true,
    desc: '操作记录（按批聚合）+ 重复操作提示（只读）',
    handler: (ctx) => {
      const q = (ctx && ctx.query) || {};
      const ops = require('../app/queries/opsLog');
      const r = ops.recent(q);
      return Object.assign(r, { repetition: ops.repetition(q) });
    },
  },
  {
    id: 'opsLog.draftImprovement', method: 'GET', path: '/api/v3/drafts/improvement',
    kind: 'read', v3: true,
    desc: '模板改进榜：近 N 天草稿被改字段 / 模板汇总（只读）',
    handler: (ctx) => require('../app/queries/opsLog').draftImprovement((ctx && ctx.query) || {}),
  },
];
