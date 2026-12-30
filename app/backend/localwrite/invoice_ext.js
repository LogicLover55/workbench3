'use strict';
/**
 * 发票扩展字段维护（2026-12-10）
 *
 * 为什么需要：3.0 的 passenger / tax_rate 落在扩展表 v3_invoice_ext（0004 迁移，v3_invoice
 * 视图左连），但**3.0 从没有任何流程写过这张表** —— 迁移那一刻抄了一次 2.1 就再没人维护，
 * 结果新抓进来的票：税率只能前端按金额反算、铁路航空票的乘车人永远为空（销方显示「空」）。
 *
 * 两列的性质不同，处理方式也分开：
 *   ① tax_rate —— 纯本地可算。2.1 的口径是「票面标注优先，票面没标（铁路票）才用税额/金额
 *      反算并吸附标准档 1/3/5/6/9/13，偏离超过 1.5 个点就取整」（tools/backfill_tax_rate.js）。
 *      2.1 的 rate_map.json 实测 210 条全是 null，等于全走反算 —— 所以这里直接反算即可，
 *      不需要再去猜票面标注，也就没有任何外部依赖。
 *   ② passenger —— 只能从票面取（铁路电子客票/航空行程单销方为空，乘车人只印在票面上）。
 *      Node 没有 PDF 文本提取能力（铁路票是 Identity-H 字体且无完整 ToUnicode，
 *      纯 Node 解不出来，实测 CMap 只有 1 个映射），因此**本文件只负责把票面地址记下来**
 *      （v3_invoice_face.face_url，易税 goodsList 行自带的 orgPath），由 tools/face_passenger.py
 *      在收尾链里下载 + fitz 提取。
 *
 * 铁律：只填空，绝不覆盖。人工补的、易税同步写进来的、票面提过的，一律不动。
 */
const { now, logOperation } = require('./_core');

const VERSION = 'invoice-ext-v1';
/** 2.1 backfill_tax_rate.js 的标准档位表（顺序即兜底顺序） */
const STD_RATES = [1, 3, 5, 6, 9, 13];

/**
 * 反算票面税率（整数百分比）—— 照抄 2.1 tools/backfill_tax_rate.js#反算段，口径不变
 * @param {number|null} amountCents 不含税金额（分）
 * @param {number|null} taxCents 税额（分）
 * @returns {number|null} 税额为 0 或金额缺失时不判（2.1 同口径，不猜 0%）
 */
function rateOf(amountCents, taxCents) {
  if (!(Number(taxCents) > 0) || !(Number(amountCents) > 0)) return null;
  const raw = (Number(taxCents) / Number(amountCents)) * 100;
  let rate = STD_RATES.reduce((b, s) => (Math.abs(s - raw) < Math.abs(b - raw) ? s : b), STD_RATES[0]);
  // 偏离标准档太远（>1.5 个点）说明不是常规税率，按整数保留
  if (Math.abs(rate - raw) > 1.5) rate = Math.round(raw);
  return rate;
}

const kindOf = url => {
  const u = String(url || '').toLowerCase().split('?')[0];
  if (/\.pdf$/.test(u)) return 'pdf';
  if (/\.(jpg|jpeg|png)$/.test(u)) return 'jpg';
  if (/\.ofd$/.test(u)) return 'ofd';
  return 'unknown';
};

/**
 * 本次同步的票：补 tax_rate（本地反算）+ 记票面地址
 *
 * @param {object} db       当前写事务的连接（withWriteTx 内）
 * @param {object} opt
 * @param {Map<string,number>} opt.idByNo  票号 → invoice.id（upsertInvoices 返回值）
 * @param {Array}  opt.invoices            归一化后的聚合票（含 amountCents/taxCents）
 * @param {Array}  opt.rows                易税原始行（含 orgPath/filePath/ofdPath）
 * @param {string} [opt.operator]
 * @returns {{version,taxRateFilled,taxRateKept,faceRecorded,faceKept,taxRateByRate}}
 */
function fillFromSync(db, opt = {}) {
  const idByNo = opt.idByNo || new Map();
  const invoices = opt.invoices || [];
  const rows = opt.rows || [];
  const out = { version: VERSION, taxRateFilled: 0, taxRateKept: 0, taxRateNoBase: 0, faceRecorded: 0, faceKept: 0, taxRateByRate: {} };
  if (!idByNo.size) return out;

  // 票面地址：同票多行取第一条非空（易税一票多行时 orgPath 相同）
  const faceByNo = new Map();
  for (const r of rows) {
    const no = String(r.invNo || '').trim();
    if (!no) continue;
    const cur = faceByNo.get(no) || {};
    if (!cur.org && r.orgPath) cur.org = String(r.orgPath);
    if (!cur.thumb && r.filePath) cur.thumb = String(r.filePath);
    if (!cur.ofd && r.ofdPath) cur.ofd = String(r.ofdPath);
    if (Object.keys(cur).length) faceByNo.set(no, cur);
  }

  const ids = [...new Set([...idByNo.values()].filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return out;
  const ph = ids.map(() => '?').join(',');
  const extNow = new Map(db.prepare(`SELECT invoice_id, passenger, tax_rate FROM v3_invoice_ext
    WHERE invoice_id IN (${ph})`).all(...ids).map(r => [r.invoice_id, r]));
  const faceNow = new Map(db.prepare(`SELECT invoice_id, face_url, source FROM v3_invoice_face
    WHERE invoice_id IN (${ph})`).all(...ids).map(r => [r.invoice_id, r]));

  const ts = now();
  const insExt = db.prepare('INSERT INTO v3_invoice_ext (invoice_id, passenger, tax_rate) VALUES (?, NULL, ?) ON CONFLICT(invoice_id) DO UPDATE SET tax_rate=excluded.tax_rate WHERE v3_invoice_ext.tax_rate IS NULL');
  const insFace = db.prepare(`INSERT INTO v3_invoice_face (invoice_id, face_url, face_kind, thumb_url, source, fetched_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(invoice_id) DO UPDATE SET
      face_url=excluded.face_url, face_kind=excluded.face_kind, thumb_url=excluded.thumb_url,
      source=excluded.source, fetched_at=excluded.fetched_at
    WHERE IFNULL(TRIM(v3_invoice_face.face_url),'') = ''`);

  for (const v of invoices) {
    const id = idByNo.get(v.invoiceNo);
    if (!id) continue;

    // ① tax_rate
    const ext = extNow.get(id);
    if (ext && ext.tax_rate != null) out.taxRateKept++;
    else {
      const rate = rateOf(v.amountCents, v.taxCents);
      if (rate == null) out.taxRateNoBase++;
      else {
        insExt.run(id, rate);
        out.taxRateFilled++;
        out.taxRateByRate[rate] = (out.taxRateByRate[rate] || 0) + 1;
      }
    }

    // ② 票面地址（只记第一次，之后不覆盖——地址可能变，但旧地址仍是同一张票的副本）
    const face = faceByNo.get(String(v.invoiceNo).trim());
    const cur = faceNow.get(id);
    if (!face || !face.org) continue;
    if (cur && cur.face_url && String(cur.face_url).trim()) { out.faceKept++; continue; }
    insFace.run(id, face.org, kindOf(face.org), face.thumb || null, 'yishui_invdetail', ts);
    out.faceRecorded++;
  }

  if (out.taxRateFilled || out.faceRecorded) {
    logOperation(db, {
      operationType: 'invoice_ext_fill', objectType: 'v3_invoice_ext', objectId: 'sync',
      after: { tax_rate: out.taxRateFilled, face_url: out.faceRecorded, by_rate: out.taxRateByRate },
      operator: opt.operator || 'sync',
    });
  }
  return out;
}

/**
 * 按票号补 tax_rate（不依赖同步行，供工具/补跑用）
 * @param {object} db 可写连接
 * @param {string[]} invNos
 */
function fillTaxRateByNos(db, invNos) {
  const nos = [...new Set((invNos || []).map(String).filter(Boolean))];
  const out = { version: VERSION, checked: 0, filled: 0, kept: 0, noBase: 0 };
  if (!nos.length) return out;
  const ph = nos.map(() => '?').join(',');
  const rows = db.prepare(`SELECT i.id, i.invoice_no, i.amount_cents, i.tax_cents,
      e.tax_rate ext_rate
    FROM invoice i LEFT JOIN v3_invoice_ext e ON e.invoice_id=i.id
    WHERE i.invoice_no IN (${ph})`).all(...nos);
  const ins = db.prepare('INSERT INTO v3_invoice_ext (invoice_id, passenger, tax_rate) VALUES (?, NULL, ?) ON CONFLICT(invoice_id) DO UPDATE SET tax_rate=excluded.tax_rate WHERE v3_invoice_ext.tax_rate IS NULL');
  for (const r of rows) {
    out.checked++;
    if (r.ext_rate != null) { out.kept++; continue; }
    const rate = rateOf(r.amount_cents, r.tax_cents);
    if (rate == null) { out.noBase++; continue; }
    ins.run(r.id, rate);
    out.filled++;
  }
  return out;
}

module.exports = { fillFromSync, fillTaxRateByNos, rateOf, kindOf, STD_RATES, VERSION };
