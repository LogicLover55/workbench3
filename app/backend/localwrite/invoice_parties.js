'use strict';
/**
 * 票面购销方补齐（2026-12-08）
 *
 * 为什么需要：易税 OCR 只回「购方名称」一个，**不回销方、不回任何税号**
 * （tools/yishui_upload.mjs 第 146 行注释写明：seller 恒空）。
 * 结果：上传落库后 invoice.seller_name / seller_tax_no / buyer_tax_no 恒空
 * —— 全库 upload 来源 28 张只有 14 张有销方（那 14 张是后来同步补的）。
 *
 * 而票在易税发票库里是有这三项的：detailQuery/goodsList 返回
 *   salesTaxName（销方名称）/ salesTaxNo（销方税号）/ purchaserTax（购方税号）
 * 所以上传/采集后只读回读一次就能补齐。
 *
 * 原则：
 *   ① 只填空列，**绝不覆盖已有值**（人工登记、易税同步写进来的都不动）。
 *   ② 只读易税，不触发任何外部写；测试进程直接跳过。
 *   ③ 查不到票（未入易税库）就如实记 missing，不猜、不落空串。
 */

const dbm = require('../repo/db');
const { withWriteTx, logOperation, now, cfg } = require('./_core');

const VERSION = 'invoice-parties-v1';
const GAP_MS = 200;            // 连续查易税留点间隔，避免触发限频
const MAX_PER_RUN = 100;

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 从易税发票库行取购销方三要素（缺就不返回该键） */
function pickParties(g) {
  const t = v => (v == null ? '' : String(v).trim());
  const out = {};
  if (t(g.salesTaxName)) out.seller_name = t(g.salesTaxName);
  if (t(g.salesTaxNo)) out.seller_tax_no = t(g.salesTaxNo);
  if (t(g.purchaserTax)) out.buyer_tax_no = t(g.purchaserTax);
  return out;
}

// 易税可能在精确查询无命中时返回模糊候选。只取可唯一归属的同号项目行。
function selectGoods(rows, no, proId) {
  const exact = rows.filter(g => {
    if (String(g.invoiceNumber ?? '') !== String(no)) return false;
    const project = g.proId ?? g.invoiceProjectId;
    if (g.invoiceProjectId != null && String(g.invoiceProjectId) !== String(project)) return false;
    return !proId || String(project) === String(proId);
  });
  return exact.length === 1 ? exact[0] : null;
}

function fillEmpty(db, inv, values, operator) {
  const current = db.prepare('SELECT seller_name,seller_tax_no,buyer_tax_no FROM invoice WHERE id=? AND invoice_no=?')
    .get(inv.id, inv.invoice_no);
  if (!current) throw new Error('票面已变化，停止补写');
  const keys = Object.keys(current).filter(k => !current[k] && values[k]);
  if (!keys.length) return null;
  const before = Object.fromEntries(keys.map(k => [k, current[k]]));
  const after = Object.fromEntries(keys.map(k => [k, values[k]]));
  db.prepare(`UPDATE invoice SET ${keys.map(k => k + '=?').join(',')}, updated_at=? WHERE id=?`)
    .run(...keys.map(k => after[k]), now(), inv.id);
  logOperation(db, {
    operationType: 'invoice_fill_parties', objectType: 'invoice', objectId: String(inv.id),
    before, after, operator: operator || 'web',
  });
  return after;
}

/**
 * 对指定票号补购销方。
 * @returns {{version,invNos,filled,unchanged,missing,failed,items,note?}}
 */
async function fillByNos(invNos, opt = {}) {
  const nos = [...new Set((invNos || []).map(String).filter(Boolean))].slice(0, MAX_PER_RUN);
  const out = { version: VERSION, invNos: nos, filled: 0, unchanged: 0, missing: 0, failed: 0, items: [] };
  if (!nos.length) { out.note = '没有票号'; return out; }

  const rt = require('../gateway/runtime');
  if (rt.inTestRunner()) { out.note = '测试进程不做外部访问（NODE_TEST_CONTEXT）'; return out; }

  const { lookupByInvoiceNo } = require('../gateway/adapters/yishui_real');
  const c = cfg();
  const db = dbm.open(c);       // 只读连接：判断哪些列是空的
  const rows = [];
  try {
    const ph = nos.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT id, invoice_no, seller_name, seller_tax_no, buyer_tax_no
        FROM invoice WHERE invoice_no IN (${ph})`).all(...nos)) rows.push(r);
  } finally { try { db.close(); } catch (e) { /* ignore */ } }

  for (const no of nos) {
    const matches = rows.filter(r => String(r.invoice_no) === no && (opt.invoiceId == null || r.id === opt.invoiceId));
    const inv = matches.length === 1 && matches[0];
    if (!inv) { out.missing++; out.items.push({ invNo: no, result: 'no-local-invoice' }); continue; }
    const needSeller = !inv.seller_name || !inv.seller_tax_no;
    const needBuyerTax = !inv.buyer_tax_no;
    if (!needSeller && !needBuyerTax) {
      out.unchanged++; out.items.push({ invNo: no, result: 'already-complete' }); continue;
    }

    let g = null;
    try {
      const lk = await lookupByInvoiceNo(no);
      g = selectGoods(lk?.rows || [], no, opt.proId);
    } catch (e) {
      out.failed++;
      out.items.push({ invNo: no, result: 'query-failed', reason: String(e.message || e).slice(0, 140) });
      await sleep(GAP_MS);
      continue;
    }
    if (!g) {
      out.missing++;
      out.items.push({ invNo: no, result: 'not-in-yishui' });
      await sleep(GAP_MS);
      continue;
    }

    try {
      const set = withWriteTx(wdb => fillEmpty(wdb, inv, pickParties(g), opt.operator));
      if (set) out.filled++;
      else out.unchanged++;
      out.items.push({ invNo: no, result: set ? 'filled' : 'unchanged', set });
    } catch (e) {
      out.failed++;
      out.items.push({ invNo: no, result: 'write-failed', reason: String(e.message || e).slice(0, 140) });
    }
    await sleep(GAP_MS);
  }

  out.note = `补 ${out.filled} 张（已完整 ${out.unchanged}，易税查不到 ${out.missing}，失败 ${out.failed}）`;
  return out;
}

/** 补全库所有缺销方的票（按 id 升序，默认 100 张/次；dryRun 只统计不发请求） */
async function fillMissing(opt = {}) {
  const limit = Math.min(MAX_PER_RUN, Math.max(1, Number(opt.limit) || MAX_PER_RUN));
  const c = cfg();
  const db = dbm.open(c);
  let nos = [];
  try {
    nos = db.prepare(`SELECT invoice_no FROM invoice
        WHERE IFNULL(seller_name,'')='' OR IFNULL(seller_tax_no,'')=''
        ORDER BY id LIMIT ?`).all(limit).map(r => String(r.invoice_no));
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  if (opt.dryRun) return { version: VERSION, dryRun: true, candidates: nos.length, invNos: nos };
  return fillByNos(nos, opt);
}

module.exports = { fillByNos, fillMissing, pickParties, VERSION, _internal: { selectGoods, fillEmpty } };
