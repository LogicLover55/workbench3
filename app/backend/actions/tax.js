'use strict';
/** 动作定义 · 税金板块（backend/actions，2026-12-09 建板块，2026-12-16 迁入声明式表） */
const taxPrepay = require('../localwrite/tax_prepay');

module.exports = [
  {
    id: 'tax.prepay.upload', method: 'POST', path: '/api/tax/prepay/upload',
    kind: 'local', target: 'wb', v3: true,
    desc: '上传完税证明',
    handler: taxPrepay.upload,
  },
  {
    id: 'tax.prepay.plan', method: 'POST', path: '/api/tax/prepay/plan',
    kind: 'local', target: 'wb', v3: true, desc: '预缴凭证预演',
    handler: taxPrepay.plan,
  },
  {
    id: 'tax.prepay.generate', method: 'POST', path: '/api/tax/prepay/generate',
    kind: 'local', target: 'wb', v3: true, desc: '生成预缴税金凭证草稿（写 voucher_draft，不写 NCC）',
    handler: taxPrepay.generate,
  },
  {
    id: 'tax.prepay.updateRows', method: 'PUT', path: '/api/tax/prepay/:id/rows',
    kind: 'local', target: 'wb', v3: true, desc: '修正完税证明税种明细（金额/科目）',
    handler: taxPrepay.updateRows,
  },
  {
    id: 'tax.prepay.void', method: 'POST', path: '/api/tax/prepay/:id/void',
    kind: 'local', target: 'wb', v3: true, desc: '作废完税证明登记',
    handler: taxPrepay.voidOne,
  },
];
