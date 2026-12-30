'use strict';
/**
 * 动作定义 · NCC 序时账（2026-12-20 阶段 1）
 *   GET  /api/v3/ncc-seq/summary   每簿每期最近一次拉取摘要（只读 v3_ncc_seq_sync）
 *   POST /api/settings/ncc-seq/refresh  拉取并落库（kind:'ops'，gate 要求 body.trigger==='ui'）
 */
module.exports = [
  {
    id: 'ncc.seqSummary', method: 'GET', path: '/api/v3/ncc-seq/summary',
    kind: 'read', v3: true,
    desc: '序时账同步摘要：每簿每期行数 / 凭证数 / 借贷合计 / 耗时 / 同步时间（只读 v3_ncc_seq_sync）',
    handler: (ctx) => require('../app/queries/nccSeq').summary((ctx && ctx.query) || {}),
  },
  {
    id: 'ncc.seqLines', method: 'GET', path: '/api/v3/ncc-seq/lines',
    kind: 'read', v3: true,
    desc: '序时账查询（§3.8）：期间 / 科目 / 摘要 / 辅助核算 / 金额 单条件或多条件 AND，分页 + 合计（只读 v3_ncc_seq_line）',
    handler: (ctx) => require('../app/queries/nccSeq').lines((ctx && ctx.query) || {}),
  },
  {
    id: 'ncc.seqReconcile', method: 'GET', path: '/api/v3/ncc-seq/reconcile',
    kind: 'read', v3: true,
    desc: '序时账勾稽：Σ序时账（末级科目）vs ncc_balance 按科目与合计对平（只读）',
    handler: (ctx) => require('../app/queries/nccSeq').reconcile((ctx && ctx.query) || {}),
  },
  {
    id: 'ncc.seqRefresh', method: 'POST', path: '/api/settings/ncc-seq/refresh', kind: 'ops',
    target: 'ncc', v3: true,
    desc: '刷新序时账：按当前账簿 + 期间拉 NCC 序时账并落库（默认当月）',
    gate: (ctx) => !!(ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => require('../localwrite/ncc_seq').refreshSeq({ body: ctx.body }),
  },
];
