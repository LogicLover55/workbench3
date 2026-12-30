'use strict';
/**
 * 发票匹配读模型（P2 invoiceMatch 规则的只读应用，P3 新增 matchV3 字段）
 * - T0 形式发票：票号/keepNo + 金额（整数分严格相等），proId 取命中易税明细行、须在 books.json 白名单（F-374 三次修订）
 * - 账簿起始期间之前的历史票：范围外·不处理（不是阻断、不计入转人工）
 * - 普通票：发票号 + 开票日期 + 销方税号三项；缺销方税号 → 阻断“待补抓销方税号”（F-375，不降级）
 */
const N = require('../../domain/rules');
const { rt, cached } = require('./_runtime');

function model() {
  return cached('invoiceMatch.model', () => {
    const { repo: q, cfg, R } = rt();
    const proOfBook = new Map(cfg.books.books.map(b => [b.key, String(b.yishui.proId)]));
    const yLines = q.all(`SELECT id, inv_no, keep_no, pro_id, pro_name, amount_tax_cents, source_invoice_id, fetched_at, book_period, book_no, billing_date
      FROM v3_yishui_invoice_line`);
    const formalCands = yLines.map(l => ({ id: l.id, invoiceNo: l.inv_no, keepNo: l.keep_no, amountCents: l.amount_tax_cents, proId: l.pro_id, ysId: l.source_invoice_id,
      fetchedAt: l.fetched_at, proName: l.pro_name, bookPeriod: l.book_period, bookNo: l.book_no, billingDate: l.billing_date }));
    const yInv = q.all('SELECT id, ys_id, invoice_no, invoice_date, seller_tax_no FROM v3_yishui_invoice');
    const yByYsId = new Map(yInv.map(y => [String(y.ys_id), y.id]));
    const ordCands = yInv.map(y => ({ id: y.id, invoiceNo: y.invoice_no, invoiceDate: y.invoice_date, sellerTaxNo: y.seller_tax_no }));
    const ctx = new Map();
    const oasOfInv = new Map();
    for (const r of q.all('SELECT r.invoice_id, r.oa_id, d.project FROM v3_oa_invoice_relation r JOIN v3_oa_document d ON d.id = r.oa_id')) {
      if (!ctx.has(r.invoice_id)) ctx.set(r.invoice_id, new Set()); if (r.project) ctx.get(r.invoice_id).add(r.project);
      if (!oasOfInv.has(r.invoice_id)) oasOfInv.set(r.invoice_id, new Set()); oasOfInv.get(r.invoice_id).add(Number(r.oa_id));
    }
    // 2026-12-22 F-374 四次修订（方案 B）：T0 多明细行逐行配对需要 OA 补助明细子表（v3_oa_document_subtable）
    const ML = R.invoiceMatch.formal && R.invoiceMatch.formal.multiLine;
    const subByOa = new Map();
    try {
      if (ML && ML.enabled) for (const r of q.all('SELECT oa_id, row_no, row_json FROM v3_oa_document_subtable WHERE table_name=? ORDER BY oa_id, row_no', [ML.subTable])) {
        let rec = null; try { rec = JSON.parse(r.row_json); } catch (e) { rec = null; }
        if (!rec) continue;
        if (!subByOa.has(r.oa_id)) subByOa.set(r.oa_id, []);
        subByOa.get(r.oa_id).push(rec);
      }
    } catch (e) { /* 未迁移 0023 的库：无子表 */ }
    for (const r of q.all('SELECT r.invoice_id, v.book FROM v3_invoice_voucher_relation_active r JOIN v3_ncc_voucher_active v ON v.id = r.voucher_id')) {
      if (!ctx.has(r.invoice_id)) ctx.set(r.invoice_id, new Set()); if (r.book) ctx.get(r.invoice_id).add(r.book);
    }
    const OOS = R.invoiceMatch.formal.periodScope.status;
    const out = new Map();
    for (const i of q.all('SELECT id, invoice_no, invoice_date, seller_tax_no, invoice_type, total_cents FROM v3_invoice')) {
      const books = [...(ctx.get(i.id) || [])];
      const inv = { invoiceType: i.invoice_type, invoiceNo: i.invoice_no, invoiceDate: i.invoice_date, sellerTaxNo: i.seller_tax_no, amountCents: i.total_cents,
        linkedProIds: books.map(b => proOfBook.get(b) || `?${b}`) };
      const formal = N.invoiceMatch.isFormal(inv, R);
      const linkedOas = [...(oasOfInv.get(i.id) || [])];
      const subRows = formal && linkedOas.length === 1 ? (subByOa.get(linkedOas[0]) || []) : [];
      let m;
      try { m = N.invoiceMatch.match(inv, formal ? formalCands : ordCands, R, { books: cfg.books, subRows }); } catch (e) { m = { status: 'manual', reason: 'rule_input_error', message: e.message }; }
      const hitYs = m.status === 'matched' && m.hit ? (formal ? (m.hit.ysId != null ? (yByYsId.get(String(m.hit.ysId)) || null) : null) : m.hit.id) : null;
      out.set(i.id, {
        kind: formal ? 'formal' : 'ordinary', status: m.status, reason: m.reason || null,
        outOfScope: m.status === OOS, pendingSellerTax: !!m.pendingRefetch,
        yishuiInvoiceId: hitYs, yishuiLineId: formal && m.hit ? m.hit.id : null, proId: m.proId || null,
        scope: m.scope ? { book: m.scope.bookKey || null, start: m.scope.start || null, period: m.scope.period || null } : null,
        missing: m.missing || [], count: m.count || null,
      });
    }
    return out;
  });
}

function of(invoiceId) { return model().get(Number(invoiceId)) || null; }

module.exports = { model, of };
