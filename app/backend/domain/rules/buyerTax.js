'use strict';
/**
 * 购买方税号字典规则（B1）——纯函数，无 IO。
 *
 * 背景：易税 OCR / 同步多数不带购买方税号（库内 40 张同名票缺税号，却已有 9 张同名的带税号票 +
 * invoice-buyer.json 白名单）。把「名称 → 税号」学成字典：
 *   ① 库里已有「名称 + 税号」的票按名称分组，取出现次数最多的税号；
 *      同一名称出现多个税号且并列第一 → 不学（宁可不补，也不猜）。
 *   ② 白名单 invoice-buyer.json 的 allowKeywords × allowTaxNos（仅当白名单税号恰好 1 个）。
 *   ③ 只用于补空缺，绝不覆盖已有税号（覆盖在调用方 SQL 的 WHERE 条件里保证）。
 */

/** 名称归一：去首尾空白与内部空白（含全角空格，「甲 公司」与「甲公司」视为同名） */
function normName(s) {
  return String(s == null ? '' : s).replace(/\s+/g, '').trim();
}

/** 税号归一：空串 / 「空」「无」「-」「—」一律视为没有税号 */
function normTax(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t || t === '空' || t === '无' || t === '-' || t === '—' || t === '/') return '';
  return t;
}

/**
 * 从样本行学字典。
 * @param {Array<{buyer_name:string, buyer_tax_no:string, n?:number}>} rows
 * @returns {Object<string,{taxNo:string, source:'learned', samples:number}>}
 */
function learn(rows) {
  const byName = new Map();
  for (const r of rows || []) {
    const nm = normName(r && r.buyer_name);
    const tx = normTax(r && r.buyer_tax_no);
    if (!nm || !tx) continue;
    if (!byName.has(nm)) byName.set(nm, new Map());
    const m = byName.get(nm);
    m.set(tx, (m.get(tx) || 0) + Number((r && r.n) || 0));
  }
  const out = {};
  for (const [nm, m] of byName) {
    const arr = [...m.entries()].sort((a, b) => b[1] - a[1]);
    // 多税号并列第一：证据冲突，不学
    if (arr.length > 1 && arr[0][1] === arr[1][1]) continue;
    out[nm] = { taxNo: arr[0][0], source: 'learned', samples: arr[0][1] };
  }
  return out;
}

/**
 * 白名单字典：allowKeywords（名称/关键词）→ allowTaxNos[0]，仅当白名单税号恰好 1 个。
 * @returns {Object<string,{taxNo:string, source:'whitelist', samples:number}>}
 */
function fromWhitelist(cfg) {
  const out = {};
  const j = cfg || {};
  const taxNos = [...new Set((j.allowTaxNos || []).map(normTax).filter(Boolean))];
  if (taxNos.length !== 1) return out;
  for (const kw of j.allowKeywords || []) {
    const nm = normName(kw);
    if (nm) out[nm] = { taxNo: taxNos[0], source: 'whitelist', samples: 0 };
  }
  return out;
}

/**
 * 合并字典：学习结果优先（有样本支撑），白名单补缺。
 * @returns {Object<string,{taxNo:string, source:string, samples:number}>}
 */
function buildDict(rows, whitelistCfg) {
  const learned = learn(rows);
  const wl = fromWhitelist(whitelistCfg);
  const out = {};
  for (const k of Object.keys(wl)) out[k] = wl[k];
  for (const k of Object.keys(learned)) out[k] = learned[k];
  return out;
}

module.exports = { normName, normTax, learn, fromWhitelist, buildDict };
