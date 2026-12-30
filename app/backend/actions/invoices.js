'use strict';
/** 动作定义 · 发票（backend/actions，2026-12-16 第二批迁移） */
const invoices = require('../localwrite/invoices');
const invoicesMisc = require('../localwrite/invoices_misc');

module.exports = [
  {
    id: 'invoices.handover', method: 'POST', path: '/api/invoices/handover',
    kind: 'local', target: 'wb', v3: false, desc: '登记交接（写库）',
    handler: invoices.handover,
  },
  {
    id: 'invoices.confirmDeduction', method: 'POST', path: '/api/invoices/:id/deduction',
    kind: 'local', target: 'wb', v3: false, desc: '确认抵扣已核对（写库）',
    handler: invoicesMisc.confirmDeduction,
  },
  {
    id: 'invoices.link', method: 'POST', path: '/api/invoices/:id/link',
    kind: 'local', target: 'wb', v3: false, desc: '人工挂单据',
    handler: invoicesMisc.link,
  },
  {
    id: 'invoices.printTickets', method: 'POST', path: '/api/invoices/print-tickets',
    kind: 'local', target: 'wb', v3: false, desc: '生成发票票面 PDF（子进程 make_ticket_pdf.py，写文件）',
    handler: invoicesMisc.printTickets,
  },
  // B1（2026-12-21）：按购买方名称分组的税号批量补全（只补空缺、只写本地库；body.apply=true 才真写）
  {
    id: 'invoices.buyerTaxFill', method: 'POST', path: '/api/invoices/buyer-tax/fill',
    kind: 'local', target: 'wb', v3: true, desc: '按名称分组补全购买方税号（只补空缺，写本地库）',
    handler: require('../localwrite/buyer_tax').fill,
  },
];
