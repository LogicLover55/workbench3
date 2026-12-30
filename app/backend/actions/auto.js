'use strict';
/** 动作定义 · 同步后自动采集 / 算抵扣额手动补跑（backend/actions，2026-12-16 第二批迁移） */
const deductionAuto = require('../localwrite/deduction_auto');
const collectAuto = require('../localwrite/collect_auto');

module.exports = [
  {
    id: 'invoices.deductionRun', method: 'POST', path: '/api/v3/invoices/deduction-run',
    kind: 'local', target: 'wb', v3: true,
    desc: '自动算抵扣额：可抵扣票种+税额>0+易税未给值的票逐张送易税 deduction 并回写（body.apply=true 才真写）',
    handler: deductionAuto.routeRun,
  },
  {
    id: 'invoices.collectRun', method: 'POST', path: '/api/v3/invoices/collect-run',
    kind: 'local', target: 'wb', v3: true,
    desc: '自动采集：票在易税池未采到项目的，按 OA 单据项目采到白名单项目（body.apply=true 才真写）',
    handler: collectAuto.routeRun,
  },
];
