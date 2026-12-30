'use strict';
/** 动作定义 · 凭证与草稿（backend/actions，2026-12-16 第二批迁移） */
const vouchers = require('../localwrite/vouchers');
const voucherGenerate = require('../localwrite/voucher_generate');
const voucherRegenerate = require('../localwrite/voucher_regenerate');

module.exports = [
  {
    id: 'vouchers.linkOa', method: 'POST', path: '/api/vouchers/:id/link-oa',
    kind: 'local', target: 'wb', v3: false, desc: '挂单据（分摊占用）',
    handler: vouchers.linkOa,
  },
  {
    id: 'vouchers.oaGap', method: 'POST', path: '/api/vouchers/:id/oa-gap',
    kind: 'local', target: 'wb', v3: false, desc: '核实差额',
    handler: vouchers.oaGap,
  },
  {
    id: 'vouchers.unlinkOa', method: 'POST', path: '/api/vouchers/:id/unlink-oa',
    kind: 'local', target: 'wb', v3: false, desc: '解绑单据',
    handler: vouchers.unlinkOa,
  },
  {
    id: 'vouchers.unlinkInvoice', method: 'POST', path: '/api/vouchers/:id/unlink-invoice',
    kind: 'local', target: 'wb', v3: false, desc: '解绑发票',
    handler: vouchers.unlinkInvoice,
  },
  {
    id: 'vouchers.oaExempt', method: 'POST', path: '/api/vouchers/:id/oa-exempt',
    kind: 'local', target: 'wb', v3: false, desc: '声明无流程',
    handler: vouchers.oaExempt,
  },
  {
    id: 'vouchers.manualClose', method: 'POST', path: '/api/vouchers/:id/manual-close',
    kind: 'local', target: 'wb', v3: false, desc: '人工核实闭环',
    handler: vouchers.manualClose,
  },
  {
    id: 'vouchers.saveDraft', method: 'PUT', path: '/api/vouchers/drafts/:id',
    kind: 'local', target: 'wb', v3: false, desc: '保存草稿',
    handler: vouchers.saveDraft,
  },
  {
    id: 'vouchers.cancelDraft', method: 'POST', path: '/api/vouchers/drafts/:id/cancel',
    kind: 'local', target: 'wb', v3: false, desc: '作废草稿',
    handler: vouchers.cancelDraft,
  },
  {
    id: 'vouchers.bindDraft', method: 'POST', path: '/api/vouchers/drafts/:id/bind',
    kind: 'local', target: 'wb', v3: false, desc: '手工绑定 PK',
    handler: vouchers.bindDraft,
  },
  {
    id: 'vouchers.draftsGenerate', method: 'POST', path: '/api/vouchers/drafts/generate',
    kind: 'local', target: 'wb', v3: false, desc: '生成草稿',
    handler: voucherGenerate.generateDrafts,
  },
  {
    id: 'vouchers.regenerateDraft', method: 'POST', path: '/api/vouchers/drafts/:id/regenerate',
    kind: 'local', target: 'wb', v3: false, desc: '重新生成',
    handler: voucherRegenerate.regenerateDraft,
  },
  {
    id: 'vouchers.switchDraft', method: 'POST', path: '/api/vouchers/drafts/:id/switch',
    kind: 'local', target: 'wb', v3: true, desc: '人工切换口径（转账增减资金/材料结算样式/借款贷方/甲方代付）',
    handler: require('../localwrite/voucher_switch').switchDraft,
  },
  // B2（2026-12-21）：免流程规则表——只读建议 / 按规则批量声明无流程 / 按规则撤销
  {
    id: 'vouchers.oaExemptSuggestions', method: 'GET', path: '/api/v3/vouchers/exempt-suggestions',
    kind: 'read', v3: true, desc: '免流程规则命中建议（只读）',
    handler: require('../localwrite/oa_exempt_rules').suggestions,
  },
  {
    id: 'vouchers.oaExemptBatch', method: 'POST', path: '/api/vouchers/oa-exempt/batch',
    kind: 'local', target: 'wb', v3: true, desc: '按规则批量声明无流程（写本地库）',
    handler: require('../localwrite/oa_exempt_rules').batchExempt,
  },
  {
    id: 'vouchers.oaExemptRuleUndo', method: 'POST', path: '/api/vouchers/oa-exempt/rule-undo',
    kind: 'local', target: 'wb', v3: true, desc: '撤销某条规则批量声明的无流程（写本地库）',
    handler: require('../localwrite/oa_exempt_rules').undoByRule,
  },
];
