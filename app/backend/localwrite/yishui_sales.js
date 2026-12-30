'use strict';
/**
 * 易税销项发票明细 → yishui_sales_line（2026-12-25，开票单「逐张发票」票源）
 *
 * 为什么需要：开票申请单生成的销项凭证要逐张发票出一组三行（应收/合同结算/销项税），
 *   票只能以真实销项发票为准（OA 子表「物品信息」是明细行，拆不出票）。易税销项接口
 *   （invoiceReport/list，抓取器 fetchers/v1/yishui_sales.mjs 已在）输出按项目/购买方/开票日期/
 *   税额/价税合计的逐张票，本模块把它镜像进 yishui_sales_line（UNIQUE(inv_no)），
 *   voucherDraftService#loadDoc 生成开票草稿时按 账簿+购买方+日期窗+金额组合 匹配取票。
 *
 * 口径：
 *   - 金额一律整数分（抓取器输出是元，浮点 ×100 四舍五入到分）；
 *   - book 只按 pro_name 与 books.json 的 yishui.proName 精确匹配，匹配不上写 NULL（不猜）；
 *   - 只增改不删：易税没返回的旧行保留（历史票仍在，匹配按开票日期窗兜住）。
 */
const { now, logOperation } = require('./_core');

const VERSION = 'yishui-sales-v1';

/** 元 → 整数分（null/空保持 null，不补 0） */
function toCents(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function normalize(rows) {
  return (rows || []).map(r => {
    const billingDate = String(r.billingDate == null ? '' : r.billingDate).slice(0, 10) || null;
    return {
      invNo: String(r.invNo == null ? '' : r.invNo).trim(),
      proName: r.proName == null ? '' : String(r.proName),
      purchaser: r.purchaser == null ? null : String(r.purchaser),
      contract: r.contract == null ? null : String(r.contract),
      noTaxCents: toCents(r.noTax),
      taxCents: toCents(r.tax),
      amountTaxCents: toCents(r.amountTax),
      taxRate: r.taxRate == null ? null : String(r.taxRate),
      billingDate,
      period: billingDate ? billingDate.slice(0, 7) : null,
      invType: r.invType == null ? null : String(r.invType),
      state: r.state == null ? null : String(r.state),
      remark: r.remark == null ? null : String(r.remark),
    };
  }).filter(r => r.invNo);
}

/**
 * 落库：yishui_sales_line upsert（按 inv_no）
 * @param {object} db 写事务连接
 * @param {Array} rows 抓取器行（yishui_sales.json#rows）
 * @param {object} opt { bookOfProName: Map, runId?, dryRun? }
 */
function apply(db, rows, opt = {}) {
  const ts = now();
  const list = normalize(rows);
  const bookOfProName = opt.bookOfProName || new Map();
  const ex = db.prepare('SELECT inv_no FROM yishui_sales_line WHERE inv_no=?');
  const up = db.prepare(`INSERT INTO yishui_sales_line
    (book, pro_name, inv_no, purchaser, contract, no_tax_cents, tax_cents, amount_tax_cents, tax_rate,
     billing_date, period, inv_type, state, remark, pulled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(inv_no) DO UPDATE SET
      book=excluded.book, pro_name=excluded.pro_name, purchaser=excluded.purchaser, contract=excluded.contract,
      no_tax_cents=excluded.no_tax_cents, tax_cents=excluded.tax_cents, amount_tax_cents=excluded.amount_tax_cents,
      tax_rate=excluded.tax_rate, billing_date=excluded.billing_date, period=excluded.period,
      inv_type=excluded.inv_type, state=excluded.state, remark=excluded.remark, pulled_at=excluded.pulled_at`);
  const stat = { rows: list.length, inserted: 0, updated: 0, bookMatched: 0 };
  for (const r of list) {
    const book = bookOfProName.get(String(r.proName || '').trim()) || null;
    if (book) stat.bookMatched++;
    const had = !!ex.get(r.invNo);
    up.run(book, r.proName, r.invNo, r.purchaser, r.contract, r.noTaxCents, r.taxCents, r.amountTaxCents,
      r.taxRate, r.billingDate, r.period, r.invType, r.state, r.remark, ts);
    if (had) stat.updated++; else stat.inserted++;
  }
  if (!opt.dryRun && list.length) {
    logOperation(db, {
      operationType: 'sync_yishui_sales', objectType: 'fetch_run', objectId: opt.runId == null ? 'yishui/sales' : String(opt.runId),
      after: { version: VERSION, ...stat },
    });
  }
  return { version: VERSION, ...stat };
}

module.exports = { VERSION, toCents, normalize, apply };
