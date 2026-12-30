'use strict';
/**
 * P7-#5  POST /api/invoices/yishui-lookup —— 按票号查易税全字段 + 本地对应值并排
 *
 * 等价移植对象：legacy/v2_workbench2/backend/services/yishuiLookupService.js#lookup
 *   （2.1 是 execFile tools/yishui_lookup.mjs，在易税页签内 fetch；这里改为直接复用
 *     gateway/adapters/yishui_real.js 的 `lookupByInvoiceNo`——同一个接口
 *     /prod-api/invoice/detailQuery/goodsList，同一套 Token 机制，只是不再拉子进程）。
 *
 * 口径：
 *   - 纯读。不写易税、不写本地库、不落 outbox（本条不进网关动作目录，理由：没有任何写动作）。
 *   - 易税返回的字段**原样全带**，不做裁剪；2.1 连未知字段都带出去，这里照旧。
 *
 * 与 2.1 的差异（记入报告）：
 *   3.0 没有"票种码→中文名"字典（config/rules 里没有 invoiceType 表，2.1 的 labels.invoiceType
 *   在 3.0 尚未移植），所以票种列显示原值，并额外标注"是否在可抵扣票种白名单里"——这是实操上
 *   真正要判断的那件事。等票种字典补进 config 后，这里应改为显示中文名。
 */
const dbm = require('../repo/db');
const ysr = require('../gateway/adapters/yishui_real');
const { cfg, err } = require('../localwrite/_core');

const FIELDS = [
  ['invoiceNumber', '发票号码'], ['invoiceCode', '发票代码'], ['invoiceType', '票种（原值）'],
  ['billingDate', '开票日期'], ['totalAmount', '不含税金额', 'money'], ['totalTax', '税额', 'money'],
  ['totalAmountTax', '价税合计', 'money'], ['taxRate', '税率'], ['deductionAmount', '易税可抵扣额', 'money'],
  ['deductible', '是否可抵扣', 'yesno'], ['operateStatus', '易税状态', 'ys'], ['proName', '易税项目'],
  ['deptName', '易税部门'], ['invoiceProjectId', '易税项目ID'], ['keepNo', '单据编号'],
  ['bookPeriod', '记账期间'], ['bookNo', '记账号'], ['salesTaxName', '销方名称'], ['salesTaxNo', '销方税号'],
  ['purchaserTax', '购方税号'], ['checkCode', '校验码'], ['collect', '采集人'], ['collectDate', '采集日期'],
  ['subbmit', '提交人'], ['subbmitDate', '提交日期'], ['acceptDate', '验收日期'], ['filePath', '票面图片'],
  ['invoiceId', '易税发票ID'], ['createTime', '易税创建时间'], ['updateTime', '易税更新时间'],
];
const KNOWN = new Set(FIELDS.map(f => f[0]));
const tidy = v => {
  if (v == null || v === '') return null;
  const s = String(v);
  return (s === '空' || s === 'null' || s === 'undefined') ? null : s;
};

function render(key, label, kind, raw, ctx) {
  const v = tidy(raw);
  if (v == null) return { key, label, value: null, text: '--' };
  if (kind === 'money') { const n = Number(v); return { key, label, value: v, text: Number.isFinite(n) ? n.toFixed(2) : v }; }
  if (kind === 'ys') { const c = ctx.ysCodes[String(v)]; return { key, label, value: v, text: c ? `${v} ${c.label}` : v }; }
  if (kind === 'yesno') return { key, label, value: v, text: (v === '1' || v === 'true' || v === '是') ? '是' : '否' };
  return { key, label, value: v, text: v };
}

function localOf(dB, invNo, ysCodes) {
  const inv = dB.prepare(`SELECT id, invoice_code, invoice_no, invoice_date, invoice_type, seller_name,
      amount_cents, tax_cents, total_cents, deductible_cents, collection_status, deduction_status, source_type
    FROM v3_invoice WHERE invoice_no=? ORDER BY id LIMIT 1`).get(invNo);
  const lines = dB.prepare(`SELECT book, pro_name, keep_no, book_period, book_no, operate_status,
      amount_tax_cents, tax_cents, deduction_cents FROM v3_yishui_invoice_line WHERE inv_no=? ORDER BY id`).all(invNo);
  const docs = inv ? dB.prepare(`SELECT o.doc_no, o.title FROM v3_oa_invoice_relation r
      JOIN v3_oa_document o ON o.id=r.oa_id WHERE r.invoice_id=? LIMIT 20`).all(inv.id) : [];
  const top = lines.slice().sort((a, b) => String(b.operate_status || '').localeCompare(String(a.operate_status || '')))[0] || null;
  const pick = k => { if (top && top[k] != null && top[k] !== '') return top[k]; const o = lines.find(l => l[k] != null && l[k] !== ''); return o ? o[k] : null; };
  return {
    exists: !!inv,
    invoiceId: inv ? inv.id : null, invoiceCode: inv ? inv.invoice_code : null, invoiceDate: inv ? inv.invoice_date : null,
    invoiceType: inv ? inv.invoice_type : null,
    sellerName: inv ? inv.seller_name : null,
    amountCents: inv ? inv.amount_cents : null, taxCents: inv ? inv.tax_cents : null, totalCents: inv ? inv.total_cents : null,
    deductibleCents: inv ? inv.deductible_cents : null, collectionStatus: inv ? inv.collection_status : null,
    deductionStatus: inv ? inv.deduction_status : null, sourceType: inv ? inv.source_type : null,
    ysLines: lines.map(l => ({
      book: l.book, proName: l.pro_name, keepNo: l.keep_no, bookPeriod: l.book_period, bookNo: l.book_no,
      ysStatus: l.operate_status, ysStatusLabel: l.operate_status ? ((ysCodes[String(l.operate_status)] || {}).label || null) : '未入池',
      totalCents: l.amount_tax_cents, taxCents: l.tax_cents, deductibleCents: l.deduction_cents,
    })),
    ysLatest: top ? {
      book: pick('book'), proName: pick('pro_name'), keepNo: pick('keep_no'), bookPeriod: pick('book_period'),
      bookNo: pick('book_no'), ysStatus: top.operate_status,
      ysStatusLabel: top.operate_status ? ((ysCodes[String(top.operate_status)] || {}).label || null) : '未入池',
      totalCents: pick('amount_tax_cents'), taxCents: pick('tax_cents'), deductibleCents: pick('deduction_cents'),
    } : null,
    docs,
  };
}

async function lookup({ body }) {
  require('../gateway/runtime').assertNoExternal();
  const b = body || {};
  const no = String(b.no || b.invNo || b.invoiceNumber || '').trim();
  if (!no) throw err('PARAM_INVALID', '需要发票号码（body.no）');
  if (no.length < 6) throw err('PARAM_INVALID', `发票号码太短：${no}`);

  let res;
  try { res = await ysr.lookupByInvoiceNo(no); }
  catch (e) { throw err('YISHUI_LOOKUP_FAILED', e.message || '易税查询失败'); }

  const dB = dbm.open(cfg());
  let local; let ysCodes; let deductibleTypes;
  try {
    ysCodes = (cfg().rules.yishuiStatus || {}).codes || {};
    deductibleTypes = (cfg().rules.deduction || {}).deductibleTypes || [];
    local = localOf(dB, no, ysCodes);
  } finally { dB.close(); }

  const rows = (res.rows || []).map((row) => {
    const fields = FIELDS.map(f => render(f[0], f[1], f[2], row[f[0]], { ysCodes }));
    const extra = Object.keys(row).filter(k => !KNOWN.has(k) && k !== 'params').sort()
      .map(k => { const v = tidy(row[k]); return { key: k, label: '原始字段：' + k, value: v, text: v == null ? '--' : String(v) }; });
    return {
      fields: fields.concat(extra),
      ysStatus: tidy(row.operateStatus),
      ysStatusLabel: (ysCodes[String(tidy(row.operateStatus))] || {}).label || null,
      invoiceTypeDeductible: deductibleTypes.map(String).includes(String(tidy(row.invoiceType))),
    };
  });

  return {
    ok: true, version: 'p7-lookup-v1', invNo: no, count: rows.length,
    deductibleTypes: deductibleTypes.map(String),
    local, rows,
    note: res.rawTotal === 0
      ? '易税里按这个票号查不到任何明细行 —— 这张票还没进易税（或在别的票号下）。'
      : (res.exactCount === 0 ? `易税按票号模糊查到 ${res.rawTotal} 行，但没有票号完全相等的行（下面展示的是模糊命中，注意核对票号）` : '这是易税「发票明细全查询」的原始内容；一张票可能有多行（多项目/多期间/多记账号）。'),
  };
}

module.exports = { lookup, FIELDS };
