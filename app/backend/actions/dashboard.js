'use strict';
/** 动作定义 · 单项目驾驶舱只读查询（2026-12-20 阶段 4） */
module.exports = [
  {
    id: 'board.project', method: 'GET', path: '/api/v3/board/project',
    kind: 'read', v3: true,
    desc: '单项目驾驶舱：合同额 / 分税率开票进度 / 累计成本费用税金 / 收款付款 / 垫资缺口 / 应收应付 / 资金头寸 / 7 个指标（只读）',
    handler: (ctx) => require('../app/queries/dashboard').project((ctx && ctx.query) || {}),
  },
  {
    id: 'board.compose', method: 'GET', path: '/api/v3/board/compose',
    kind: 'read', v3: true,
    desc: '驾驶舱指标构成：按维度拆分组，Σ构成 = 总额（差额显式给出）（只读）',
    handler: (ctx) => require('../app/queries/dashboard').compose((ctx && ctx.query) || {}),
  },
];
