'use strict';
/**
 * 动作定义 · 月结办理（2026-12-22）
 *   GET  /api/closing/flow           办理视图（只读；门禁/步骤/缺口）
 *   POST /api/closing/flow/generate  生成/重生成手工结转草稿（本地写；默认 dry-run，apply:true 才落库）
 *   POST /api/closing/flow/cancel    作废未写入的月结草稿（本地写）
 *   POST /api/closing/flow/refresh   重拉当月 NCC 余额（读 NCC + 写本地；trigger:'ui' 才接管）
 *   POST /api/closing/flow/transfer  执行自定义转账序号1/2/3（CDP 写 NCC + 写本地；trigger:'ui' 才接管）
 *   POST /api/closing/flow/complete  完成月结并加锁（终验全过才允许）
 *   POST /api/closing/flow/unlock    解锁（仅最近已月结期间；必填原因；写审计）
 */
const ui = (ctx) => !!(ctx.body && ctx.body.trigger === 'ui');

module.exports = [
  {
    id: 'closing.flow', method: 'GET', path: '/api/closing/flow', kind: 'read', v3: true,
    desc: '月结办理视图：手工/转账步骤、门禁、终验项、是否可操作（只读）',
    handler: (ctx) => require('../app/queries/closingFlow').flow((ctx && ctx.query) || {}),
  },
  {
    id: 'closing.flowGenerate', method: 'POST', path: '/api/closing/flow/generate', kind: 'local', v3: true,
    desc: '月结办理：生成/重生成手工结转凭证草稿（本地写；默认 dry-run，apply:true 落库）',
    handler: (ctx) => require('../localwrite/closing_flow').generateDrafts({ body: ctx.body }),
  },
  {
    id: 'closing.flowCancel', method: 'POST', path: '/api/closing/flow/cancel', kind: 'local', v3: true,
    desc: '月结办理：作废未写入的月结草稿（本地写；默认 dry-run，apply:true 落库）',
    handler: (ctx) => require('../localwrite/closing_flow').cancelDraft({ body: ctx.body }),
  },
  {
    id: 'closing.flowRefresh', method: 'POST', path: '/api/closing/flow/refresh', kind: 'ops',
    target: 'ncc', v3: true, desc: '月结办理：重拉当月 NCC 余额并核对（读 NCC + 写本地；trigger:ui 才接管）', gate: ui,
    handler: (ctx) => require('../localwrite/closing_flow').refreshBalance({ body: ctx.body }),
  },
  {
    id: 'closing.flowTransfer', method: 'POST', path: '/api/closing/flow/transfer', kind: 'ops',
    target: 'ncc', v3: true, desc: '月结办理：执行自定义转账某序号（CDP 写 NCC；序号1含遗留调平；trigger:ui 才接管）', gate: ui,
    handler: (ctx) => require('../localwrite/closing_flow').runTransfer({ body: ctx.body }),
  },
  {
    id: 'closing.flowComplete', method: 'POST', path: '/api/closing/flow/complete', kind: 'local', v3: true,
    desc: '月结办理：完成月结并加期间锁（终验全过才允许；本地写）',
    handler: (ctx) => require('../localwrite/closing_flow').complete({ body: ctx.body }),
  },
  {
    id: 'closing.flowUnlock', method: 'POST', path: '/api/closing/flow/unlock', kind: 'local', v3: true,
    desc: '月结办理：解锁已月结期间（仅最近已月结期间；必填原因；写审计）',
    handler: (ctx) => require('../localwrite/closing_flow').unlock({ body: ctx.body }),
  },
];
