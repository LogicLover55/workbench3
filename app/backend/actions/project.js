'use strict';
/**
 * 动作定义 · 项目档案（项目维护 / 合同档案）2026-12-20 阶段 3
 *   GET  /api/v3/project-profile              档案 + 派生值 + 校验
 *   PUT  /api/v3/project-profile              保存（本地写：校验 + 版本 +1 + 历史快照 + 审计）
 *   GET  /api/v3/project-profile/history      版本列表
 *   GET  /api/v3/project-profile/history/:version  某版快照
 *   POST /api/v3/project-profile/restore      按旧版本恢复（生成新版本）
 *   POST /api/v3/project-profile/copy         复制到另一账套
 *   POST /api/v3/project-profile/safety-fill  从序时账带入安措费已支付/已使用（只读汇总）
 */
module.exports = [
  {
    id: 'project.profileGet', method: 'GET', path: '/api/v3/project-profile',
    kind: 'read', v3: true,
    desc: '项目档案：档案内容 + 派生值（不含税/税额/节点金额/保证金）+ 校验提示（只读）',
    handler: (ctx) => require('../app/queries/projectProfile').get((ctx && ctx.query) || {}),
  },
  {
    id: 'project.profileSave', method: 'PUT', path: '/api/v3/project-profile',
    kind: 'local', target: 'wb', v3: true,
    desc: '保存项目档案（校验 + 版本 +1 + 历史快照 + 审计）',
    handler: (ctx) => require('../localwrite/projectProfile').save({ body: ctx.body }),
  },
  {
    id: 'project.profileHistory', method: 'GET', path: '/api/v3/project-profile/history',
    kind: 'read', v3: true,
    desc: '项目档案历史版本列表（只读）',
    handler: (ctx) => require('../app/queries/projectProfile').history((ctx && ctx.query) || {}),
  },
  {
    id: 'project.profileHistoryOne', method: 'GET', path: '/api/v3/project-profile/history/:version',
    kind: 'read', v3: true,
    desc: '项目档案某一版快照（只读）',
    handler: (ctx) => require('../app/queries/projectProfile').historyOne((ctx && ctx.query) || {}, ctx.params && ctx.params.version),
  },
  {
    id: 'project.profileRestore', method: 'POST', path: '/api/v3/project-profile/restore',
    kind: 'local', target: 'wb', v3: true,
    desc: '按历史版本恢复项目档案（生成新版本，不删历史）',
    handler: (ctx) => require('../localwrite/projectProfile').restore({ body: ctx.body }),
  },
  {
    id: 'project.profileCopy', method: 'POST', path: '/api/v3/project-profile/copy',
    kind: 'local', target: 'wb', v3: true,
    desc: '复制项目档案到另一账套（新建账套时克隆用）',
    handler: (ctx) => require('../localwrite/projectProfile').copy({ body: ctx.body }),
  },
  {
    id: 'project.profileSafetyFill', method: 'POST', path: '/api/v3/project-profile/safety-fill',
    kind: 'local', target: 'wb', v3: true,
    desc: '从序时账带入安措费已支付 / 已使用（只读汇总，不写库）',
    handler: (ctx) => require('../localwrite/projectProfile').safetyFill({ body: ctx.body }),
  },
];
