'use strict';
/**
 * 易税开票申请 → 本地镜像 + 与 OA 开票单匹配（2026-12-14，方案 1）
 *
 * 解决什么（D5）：开票单 OA 表单只给「应承担的附加税费」合计，缺城建/教育/地方教育三项，
 *   凭证草稿被 surtax_split_missing 阻断（此前三项是手工塞 oa_document_field 的临时做法）。
 *   三项源明细只在易税开票申请详情 internalPaymentForm 里 → 本模块把申请镜像进
 *   v3_yishui_billing（0019 迁移），并把匹配结果与三项写回 oa_document_field，
 *   凭证草稿/单据详情沿用原路径读取，不需要改口径。
 *
 * 匹配为什么只能靠推断：易税开票申请主键只有 invoiceBillingDetailId，没有报账单号，
 *   与 OA 单据之间没有直接外键。可用维度只有 proId→账簿 + 申请金额 + 开票期间，
 *   所以匹配**只作建议**（match_kind 如实记录），对不上不阻断同步、也不阻断生成，
 *   由 surtax_split_missing 在真正生成凭证时兜底提示。
 *
 * 铁律：不猜。金额或期间只能唯一命中才算匹配；命中多于一张就记 ambiguous 不写 oa_id。
 */
const { now, logOperation } = require('./_core');

const VERSION = 'yishui-billing-v1';

/** 镜像进 oa_document_field 的 4 列（关键：凭证草稿读的就是这些 key）
 *  金额一律写「元」的两位小数字符串（同 OA 表单口径）；写分会被 toCents 再乘 100，放大 100 倍。 */
const yuan = c => (c == null ? null : (Number(c) / 100).toFixed(2));
const MIRROR = [
  { key: 'surtax_city', name: '城建税', pick: b => yuan(b.cityCents) },
  { key: 'surtax_edu', name: '教育费附加', pick: b => yuan(b.eduCents) },
  { key: 'surtax_local_edu', name: '地方教育附加', pick: b => yuan(b.localEduCents) },
  { key: 'yishui_billing_id', name: '易税开票申请ID', pick: b => b.billingId },
];

const periodOf = d => String((d && d.business_date) || '').slice(0, 7);

/**
 * 纯匹配：给申请 + OA 候选单据，算每张申请应挂到哪张单
 *
 * @param {Array} bills 申请（billingId/proId/period/amountCents）
 * @param {Array} docs  OA 候选（id/doc_no/project/amount_cents/business_date）
 * @param {Map<string,string>} bookOfProId proId → 账簿 key
 * @returns {{byBill: Map<string,{oaId:number|null,kind:string}>, notes: string[]}}
 */
function matchBillings(bills, docs, bookOfProId) {
  const byBill = new Map();
  const notes = [];
  const cands = new Map();   // billingId → 候选 doc 列表（同分优先期间命中）

  for (const b of bills) {
    const book = bookOfProId.get(String(b.proId || ''));
    if (!book) { byBill.set(b.billingId, { oaId: null, kind: 'unknown_project' }); continue; }
    // 2026-12-18：OA 开票单表单自带 yishui_ref（=易税开票申请 billingId），这是最可靠的外键。
    // 优先按它精确命中（同账簿校验 proId 归属），命中即 matched，不再靠金额+期间推断
    // —— 2369/2345/2332/2306 这类金额拆分（如 76m = 2306 21.4m + 2319 54.6m）或红字冲减单
    // 金额对不上时，旧推断永远 unmatched，甲方与附加税三项都取不到。
    const byRef = docs.filter(d => String(d.yishui_ref || '').trim() === String(b.billingId));
    if (byRef.length === 1 && byRef[0].project === book) {
      byBill.set(b.billingId, { oaId: byRef[0].id, kind: 'yishui_ref' });
      continue;
    }
    if (b.amountCents == null) { byBill.set(b.billingId, { oaId: null, kind: 'no_amount' }); continue; }
    const sameBook = docs.filter(d => d.project === book && Number(d.amount_cents) === Number(b.amountCents));
    const samePeriod = sameBook.filter(d => periodOf(d) === String(b.period || ''));
    let kind = null, pool = [];
    if (samePeriod.length === 1) { kind = 'pro_amount_period'; pool = samePeriod; }
    else if (samePeriod.length > 1) { kind = 'ambiguous'; pool = samePeriod; }
    else if (sameBook.length === 1) { kind = 'pro_amount'; pool = sameBook; }
    else if (sameBook.length > 1) { kind = 'ambiguous'; pool = sameBook; }
    else { kind = 'unmatched'; pool = []; }
    cands.set(b.billingId, pool);
    byBill.set(b.billingId, { oaId: pool.length === 1 ? pool[0].id : null, kind });
  }

  // 一单一票：多个申请命中同一张 OA 单 → 谁也不能定，全部退回 ambiguous
  const hit = new Map();
  for (const [bid, v] of byBill) if (v.oaId != null) {
    if (!hit.has(v.oaId)) hit.set(v.oaId, []);
    hit.get(v.oaId).push(bid);
  }
  for (const [oaId, bids] of hit) {
    if (bids.length <= 1) continue;
    for (const bid of bids) byBill.set(bid, { oaId: null, kind: 'ambiguous' });
    notes.push(`OA 单 ${oaId} 同时命中 ${bids.length} 张开票申请（${bids.join('/')}），已全部退回人工`);
  }
  return { byBill, notes };
}

/** 元分转换的行归一化（抓取器已按分输出，这里只补缺省，不做二次换算） */
function normalize(bills) {
  return (bills || []).map(b => ({
    billingId: String(b.billingId),
    proId: String(b.proId || ''),
    proName: b.proName || '',
    period: String(b.period || ''),
    status: b.status || null,
    statusMsg: b.statusMsg || null,
    invoiceType: b.invoiceType || null,
    amountCents: b.amountCents == null ? null : Number(b.amountCents),
    taxCents: b.taxCents == null ? null : Number(b.taxCents),
    netCents: b.netCents == null ? null : Number(b.netCents),
    rate: b.rate || null,
    buyerName: b.buyerName || null,
    contractName: b.contractName || null,
    vatCents: b.vatCents == null ? null : Number(b.vatCents),
    surtaxTotalCents: b.surtaxTotalCents == null ? null : Number(b.surtaxTotalCents),
    cityCents: b.cityCents == null ? null : Number(b.cityCents),
    eduCents: b.eduCents == null ? null : Number(b.eduCents),
    localEduCents: b.localEduCents == null ? null : Number(b.localEduCents),
    withholdTotalCents: b.withholdTotalCents == null ? null : Number(b.withholdTotalCents),
    rawJson: b.raw ? JSON.stringify(b.raw) : null,
  }));
}


/**
 * 落库：v3_yishui_billing upsert → 匹配 → oa_document_field 镜像
 * @param {object} db    写事务连接
 * @param {Array} rows   抓取器行
 * @param {object} opt   { bookOfProId: Map, dryRun?: boolean }
 */
function apply(db, rows, opt = {}) {
  const ts = now();
  const bills = normalize(rows);
  const bookOfProId = opt.bookOfProId || new Map();

  const docs = db.prepare(`SELECT d.id, d.doc_no, d.project, d.amount_cents, d.business_date,
      (SELECT f.field_value FROM oa_document_field f
        WHERE f.oa_id=d.id AND f.field_key='yishui_ref' AND TRIM(IFNULL(f.field_value,''))<>''
        ORDER BY f.id DESC LIMIT 1) AS yishui_ref
    FROM oa_document d WHERE d.process_type='invoice' AND d.business_scope='in_scope'`).all();

  // 已匹配过的稳定边界：本次推断不出结果时保留上次的 oa_id（人工确认不会被抓取冲掉）
  const prev = new Map(db.prepare('SELECT billing_id, oa_id FROM v3_yishui_billing').all().map(r => [r.billing_id, r.oa_id]));

  const { byBill, notes } = matchBillings(bills, docs, bookOfProId);

  const up = db.prepare(`INSERT INTO v3_yishui_billing
    (billing_id,pro_id,pro_name,period,status,status_msg,invoice_type,amount_cents,tax_cents,net_cents,rate,
     buyer_name,contract_name,vat_cents,surtax_total_cents,city_cents,edu_cents,local_edu_cents,withhold_total_cents,
     oa_id,match_kind,matched_at,fetched_at,raw_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(billing_id) DO UPDATE SET
      pro_id=excluded.pro_id, pro_name=excluded.pro_name, period=excluded.period,
      status=excluded.status, status_msg=excluded.status_msg, invoice_type=excluded.invoice_type,
      amount_cents=excluded.amount_cents, tax_cents=excluded.tax_cents, net_cents=excluded.net_cents, rate=excluded.rate,
      buyer_name=excluded.buyer_name, contract_name=excluded.contract_name,
      vat_cents=excluded.vat_cents, surtax_total_cents=excluded.surtax_total_cents,
      city_cents=excluded.city_cents, edu_cents=excluded.edu_cents, local_edu_cents=excluded.local_edu_cents,
      withhold_total_cents=excluded.withhold_total_cents,
      oa_id=excluded.oa_id, match_kind=excluded.match_kind, matched_at=excluded.matched_at,
      fetched_at=excluded.fetched_at, raw_json=excluded.raw_json`);

  const delMirror = db.prepare(`DELETE FROM oa_document_field WHERE oa_id=? AND source='yishui_billing'`);
  const insMirror = db.prepare(`INSERT INTO oa_document_field
    (oa_id, field_name, field_value, fetched_at, field_key, is_manual, source)
    VALUES (?,?,?,?,?,0,'yishui_billing')`);

  const stat = { rows: bills.length, matched: 0, kept: 0, ambiguous: 0, unmatched: 0, mirrored: 0, notes };
  const mirroredOa = new Set();

  for (const b of bills) {
    const m = byBill.get(b.billingId) || { oaId: null, kind: 'unmatched' };
    let oaId = m.oaId, kind = m.kind;
    if (oaId == null && prev.get(b.billingId) != null) { oaId = prev.get(b.billingId); kind = kind + '_keep'; }
    up.run(b.billingId, b.proId, b.proName, b.period, b.status, b.statusMsg, b.invoiceType,
      b.amountCents, b.taxCents, b.netCents, b.rate, b.buyerName, b.contractName,
      b.vatCents, b.surtaxTotalCents, b.cityCents, b.eduCents, b.localEduCents, b.withholdTotalCents,
      oaId, kind, oaId == null ? null : ts, ts, b.rawJson);

    if (oaId == null) {
      if (String(kind).startsWith('ambiguous')) stat.ambiguous++;
      else stat.unmatched++;
      continue;
    }
    if (m.oaId != null) stat.matched++; else stat.kept++;

    // 镜像：先删后插，幂等（同单重复跑不会堆行）
    const fields = MIRROR.map(f => ({ key: f.key, name: f.name, val: f.pick(b) })).filter(f => f.val != null && f.val !== '');
    if (!fields.length) continue;
    delMirror.run(oaId);
    for (const f of fields) insMirror.run(oaId, f.name, String(f.val), ts, f.key);
    stat.mirrored++;
    mirroredOa.add(oaId);
  }

  if (!opt.dryRun) {
    logOperation(db, {
      operationType: 'sync_yishui_billing', objectType: 'fetch_run', objectId: opt.runId == null ? 'yishui/billing' : opt.runId,
      after: { version: VERSION, ...stat, mirroredOa: mirroredOa.size },
    });
  }
  return { version: VERSION, ...stat, mirroredOa: [...mirroredOa] };
}

module.exports = { VERSION, matchBillings, normalize, apply, MIRROR, periodOf, yuan };
