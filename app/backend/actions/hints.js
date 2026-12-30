'use strict';
/**
 * 动作定义 · 错误提示「怎么处理」只读查询（backend/actions，2026-12-20 阶段 6）
 *   GET /api/meta/fix-hints         全部词典（前端启动取一次）
 *   GET /api/meta/fix-hints/:code   单条（缺失 code 返回 found:false，不报错）
 */
module.exports = [
  {
    id: 'meta.fixHints', method: 'GET', path: '/api/meta/fix-hints',
    kind: 'read', v3: true,
    desc: '错误提示白话词典：读 config/fix-hints.json（code → 标题 / 处理步骤 / 跳转链接）',
    handler: () => require('../app/queries/fixHints').all(),
  },
  {
    id: 'meta.fixHint', method: 'GET', path: '/api/meta/fix-hints/:code',
    kind: 'read', v3: true,
    desc: '单条错误提示：按 code 取处理步骤（缺失 code 返回 found:false，界面只显示原报错）',
    handler: ({ params }) => require('../app/queries/fixHints').get(params && params.code),
  },
];
