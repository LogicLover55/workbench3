'use strict';
const { scopeBooks, defaultBook } = require('../backend/domain/rules/bookScope');

/**
 * P3 接口样本：从库里取真实 id / 账簿 / 期间，给每条 GET 生成调用用例（测试与对比共用）。
 * repo 需提供 get/all（3.0 readRepo，或对比工具里 2.1 的只读查询函数）——只用 SELECT。
 */
function samples(repo, v = (t) => t, registry = require('../backend/app/config').load().books) {
  const one = (sql, p = []) => { const r = repo.get(sql, p); return r ? Object.values(r)[0] : null; };
  const books = scopeBooks(registry);
  const book = defaultBook(registry);
  if (!book) throw new Error('无法生成 P3 样本，请启用账簿并核对 scope.defaultBook');
  // 下钻使用同一张有效凭证的期间和分录科目，避免拼出不存在的组合。
  const drill = repo.get(`SELECT v.fiscal_year || '-' || printf('%02d', CAST(v.period AS INTEGER)) AS period,
      l.subject_code AS code
    FROM ${v('ncc_voucher')} v JOIN ${v('ncc_voucher_line')} l ON l.voucher_id=v.id
    WHERE v.book=? AND v.vanished_at IS NULL AND CAST(v.fiscal_year AS INTEGER) BETWEEN 1000 AND 9999
      AND CAST(v.period AS INTEGER) BETWEEN 1 AND 12 AND TRIM(l.subject_code)<>''
    ORDER BY v.fiscal_year DESC, CAST(v.period AS INTEGER) DESC, v.id DESC, l.subject_code LIMIT 1`, [book]);
  if (!drill?.period || !drill.code) throw new Error(`账簿 ${book} 没有可用的凭证期间和科目，无法生成 P3 下钻样本`);
  const s = {
    oaId: one(`SELECT id FROM ${v('oa_document')} WHERE business_scope='in_scope' ORDER BY id LIMIT 1`),
    oaIdInvoice: one(`SELECT d.id FROM ${v('oa_document')} d WHERE d.business_scope='in_scope' AND d.process_type='report'
      AND EXISTS (SELECT 1 FROM ${v('oa_invoice_relation')} r WHERE r.oa_id=d.id) ORDER BY d.id LIMIT 1`),
    oaIdReceipt: one(`SELECT id FROM ${v('oa_document')} WHERE business_scope='in_scope' AND process_type='receipt' ORDER BY id LIMIT 1`),
    oaIdOut: one(`SELECT id FROM ${v('oa_document')} WHERE business_scope<>'in_scope' ORDER BY id LIMIT 1`),
    invoiceId: one(`SELECT i.id FROM ${v('invoice')} i WHERE EXISTS (SELECT 1 FROM ${v('oa_invoice_relation')} r WHERE r.invoice_id=i.id) ORDER BY i.id LIMIT 1`),
    invoiceIdT0: one(`SELECT id FROM ${v('invoice')} WHERE invoice_type='T0' ORDER BY id LIMIT 1`),
    voucherId: one(`SELECT v.id FROM ${v('ncc_voucher')} v WHERE v.book=? AND v.vanished_at IS NULL AND EXISTS (SELECT 1 FROM ${v('invoice_voucher_relation')} r WHERE r.voucher_id=v.id) ORDER BY v.id LIMIT 1`, [book]),
    voucherIdPlain: one(`SELECT id FROM ${v('ncc_voucher')} WHERE book=? AND vanished_at IS NULL ORDER BY id DESC LIMIT 1`, [book]),
    draftId: one(`SELECT id FROM ${v('voucher_draft')} ORDER BY id DESC LIMIT 1`),
    transferBatchId: one(`SELECT id FROM ${v('transfer_batch')} ORDER BY id DESC LIMIT 1`),
    reserveBatchId: one(`SELECT id FROM ${v('reserve_batch')} ORDER BY id DESC LIMIT 1`),
    closingRunId: one(`SELECT id FROM ${v('closing_run')} ORDER BY id DESC LIMIT 1`) || 1,
    // 2026-12-10：移交批次明细（按批号取，取最新一个批次）
    handoverBatchNo: one(`SELECT batch_no FROM ${v('invoice_handover')} ORDER BY id DESC LIMIT 1`),
    books, book, period: drill.period, code: drill.code,
  };
  return s;
}

/** 每条路由的调用用例（path 已代入参数） */
function casesOf(route, s) {
  const P = (path, query) => ({ path, query });
  const { book, period, code } = s;
  switch (route) {
    case '/api/workbench/docs/:oaId': return [P(`/api/workbench/docs/${s.oaIdInvoice}`), P(`/api/workbench/docs/${s.oaIdReceipt}`), P('/api/workbench/docs/99999999'), ...(s.oaIdStale ? [P(`/api/workbench/docs/${s.oaIdStale}`)] : [])];
    case '/api/oa/docs/:oaId': return [P(`/api/oa/docs/${s.oaIdInvoice}`), P(`/api/oa/docs/${s.oaIdOut}`), ...(s.oaIdStale ? [P(`/api/oa/docs/${s.oaIdStale}`)] : [])];
    case '/api/oa/docs/:oaId/timeline': return [P(`/api/oa/docs/${s.oaIdInvoice}/timeline`)];
    case '/api/oa/docs/:oaId/form-invoice-plan': return [P(`/api/oa/docs/${s.oaIdReceipt || s.oaId}/form-invoice-plan`)];
    case '/api/closure/:oaId': return [P(`/api/closure/${s.oaIdInvoice}`), P(`/api/closure/${s.oaIdReceipt}`)];
    case '/api/invoices/:id': return [P(`/api/invoices/${s.invoiceId}`), P(`/api/invoices/${s.invoiceIdT0}`)];
    // 2026-12-10：移交批次明细。库里没有批次时退一个不存在的批号，由 get.test.js 的 EXPECT 认 404
    case '/api/invoices/handover/batches/:batchNo':
      return s.handoverBatchNo
        ? [P(`/api/invoices/handover/batches/${encodeURIComponent(s.handoverBatchNo)}`, { book })]
        : [P('/api/invoices/handover/batches/H0')];
    case '/api/vouchers/:id': return [P(`/api/vouchers/${s.voucherId}`)];
    case '/api/vouchers/:id/docs': return [P(`/api/vouchers/${s.voucherId}/docs`)];
    case '/api/vouchers/:id/link-candidates': return [P(`/api/vouchers/${s.voucherIdPlain}/link-candidates`)];
    case '/api/vouchers/:id/form-invoice-plan': return [P(`/api/vouchers/${s.voucherId}/form-invoice-plan`)];
    case '/api/vouchers/drafts/:id': return [P(`/api/vouchers/drafts/${s.draftId}`)];
    case '/api/transfer/batch/:id': return [P(`/api/transfer/batch/${s.transferBatchId}`)];
    case '/api/reserve/batch/:id': return [P(`/api/reserve/batch/${s.reserveBatchId}`)];
    case '/api/closing/exec/runs/:id': return [P(`/api/closing/exec/runs/${s.closingRunId}`)];
    case '/api/reimb/run-all/:id': return [P('/api/reimb/run-all/job-x')];
    case '/api/transfer/source': return [P('/api/transfer/source', { id: 'MANUAL|x' })];
    case '/api/finance/board': return s.books.map(b => P(route, { book: b }));
    case '/api/compare/overview': case '/api/closing/board': return [P(route, { book }), P(route, { book, period })];
    case '/api/compare/drill': return [P(route, { book, period, code })];
    case '/api/closing/matrix': return [P(route, { book })];
    case '/api/closing/exec/preflight': case '/api/closing/exec/plan': case '/api/closing/exec/snapshot': return [P(route, { book, period })];
    case '/api/closing/exec/runs': return [P(route)];
    case '/api/workbench/summary': return [P(route), P(route, { project: book })];
    case '/api/workbench/todos': return [P(route), P(route, { group: 'invoice' }), P(route, { onlyTodo: '0', sort: 'amount', pageSize: '100' }), P(route, { keyword: '报销', page: '2' })];
    case '/api/workbench/closed': return [P(route), P(route, { project: book })];
    case '/api/workbench/exceptions': return [P(route), P(route, { type: 'deduction_missing' })];
    case '/api/oa/docs': return [P(route), P(route, { project: book, processType: 'report' })];
    case '/api/invoices': return [P(route), P(route, { book, pageSize: '200' }), P(route, { type: 'T0' })];
    case '/api/invoices/uncertified': case '/api/invoices/uncertified/export': return [P(route), P(route, { book })];
    case '/api/vouchers': return [P(route), P(route, { book, period }), P(route, { includeVanished: '1', pageSize: '200' })];
    case '/api/vouchers/periods': return [P(route, { book }), P(route, { book, includeVanished: '1' })];
    case '/api/vouchers/chain-summary': return [P(route, { book }), P(route, { book, period })];
    case '/api/vouchers/drafts': case '/api/vouchers/pending': return [P(route), P(route, { book })];
    case '/api/closure/matrix': return [P(route), P(route, { project: book, onlyFailed: '1' })];
    case '/api/reserve/candidates': return [P(route), P(route, { book })];
    case '/api/settings/subjects': return [P(route, { book })];
    case '/api/settings/aux-health': return [P(route)];
    default: return [P(route)];
  }
}

module.exports = { samples, casesOf };
