'use strict';
/**
 * 2026-12-28 项目负责人口径：OA 单据列表「关键字段」清洗（形态 C 各流程业务列 + 全部视图摘要）。
 *   纯函数：口径全来自 config/rules/oa-flow-layout.json（listColumns / listValueClean / receiptFeeRules）。
 *   - 字段取值：fields 候选键依次取第一个清洗后有值的（原始字段行按 显示值 > 普通 > 占位/PK 排名）；
 *   - 派生：derive = reportType（报销小类） / counterparty（对方单位） / invoiceSeller（发票销方，易税采集后返回） /
 *           receiptPlatformFee（收工程款-上交平台管理费，OA 表单无键列「其他」） / receiptOrgFee（收款总额 × 机关费率） /
 *           reviewContractNo（2026-12-29：refField 引用的合同评审单的合同编号） /
 *           subtableField（2026-12-29：子表首行某列，如材料类型=材料信息.名称） /
 *           yearMonth（2026-12-29：fields → year+month → 日期字段/单据日期，取 YYYY-MM） /
 *           monthNumber（2026-12-29：fields → 日期字段/单据日期，取月份数字）；
 *   - 兜底（2026-12-29）：titleKeywords（标题关键词→固定值）、titlePattern（标题正则捕获组 1）、fallback=applicant；
 *   - 清洗：去空白、去掉开头【撤回/驳回…】前缀、剔除占位（未确定/未确认/待定）与32位档案 PK；
 *   - 摘要（全部视图单据列主行）：流程类型 · 非空文本关键字段；一个字段都没有时只显示流程类型（副行带单号）。
 */
const W = 'oa-flow-layout.json';
const need = (v, what) => { if (v === undefined || v === null) throw new Error(`oaListFields：缺配置 ${what}`); return v; };
const re = (p) => new RegExp(p);

/** 去掉开头【撤回/驳回…】前缀（2026-12-28 项目负责人：这类前缀没有意义、不显示也不解析）；空返回 null */
function stripPrefix(v, R) {
  const C = need(R.oaFlowLayout.listValueClean, `${W}#listValueClean`);
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  return s.replace(re(need(C.stripPrefixPattern, `${W}#listValueClean.stripPrefixPattern`)), '').trim() || null;
}

function cleanText(v, R) {
  const C = need(R.oaFlowLayout.listValueClean, `${W}#listValueClean`);
  const s = stripPrefix(v, R);
  if (!s) return null;
  if (re(need(C.unknownPattern, `${W}#listValueClean.unknownPattern`)).test(s)) return null;
  if (re(need(C.pkPattern, `${W}#listValueClean.pkPattern`)).test(s)) return null;
  return s;
}

/** 金额文本（元，可带千分位）→ 整数分；解析不了返回 null */
function centsOf(v) {
  const s = String(v == null ? '' : v).trim().replace(/,/g, '');
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const frac = (m[3] || '').padEnd(2, '0');
  const n = Number(m[2]) * 100 + Number(frac);
  return m[1] ? -n : n;
}

/** 原始字段行 → 每个 field_key 取排名最高（显示值 > 普通 > 占位/PK/不需映射）且有值的一行；无键列按 field_name 保留 */
function indexFields(rawFields, R) {
  const C = need(R.oaFlowLayout.listValueClean, `${W}#listValueClean`);
  const unk = re(need(C.unknownPattern, `${W}#listValueClean.unknownPattern`));
  const pk = re(need(C.pkPattern, `${W}#listValueClean.pkPattern`));
  const best = new Map(); const byName = new Map();
  for (const f of (rawFields || [])) {
    const v = String(f.field_value == null ? '' : f.field_value).trim();
    const nm = String(f.field_name || '');
    if (f.field_key == null) { if (nm && v && !byName.has(nm)) byName.set(nm, v); continue; }
    if (!v) continue;
    let rk = 1;
    if (/\(显示值\)/.test(nm)) rk = 3;
    else if (pk.test(v) || unk.test(v) || /不需映射/.test(nm)) rk = 0;
    const prev = best.get(f.field_key);
    if (!prev || rk > prev.rk) best.set(f.field_key, { v, rk });
  }
  const out = new Map();
  for (const [k, x] of best) if (x.rk > 0) out.set(k, x.v);
  return { fields: out, nullKeyByName: byName };
}

/** 收工程款两项管理费：platform=表单「其他」（分）；org=收款总额（转出金额+其他）× 机关费率，四舍五入到分 */
function receiptFees(row, fx, R, extra) {
  const F = need(R.oaFlowLayout.receiptFeeRules, `${W}#receiptFeeRules`);
  const otherRaw = fx.nullKeyByName.get(need(F.platformFieldName, `${W}#receiptFeeRules.platformFieldName`));
  const platform = centsOf(otherRaw);
  const book = String((row && (row.project || row.book)) || (extra && extra.book) || '');
  const rate = (F.orgRatePctByBook || {})[book];
  const amt = row && row.amountCents != null ? Number(row.amountCents) : null;
  const gross = (amt != null && platform != null) ? amt + platform : null;
  const org = (gross != null && typeof rate === 'number' && rate > 0 && rate <= 100) ? Math.round(gross * rate / 100) : null;
  return { platform, org };
}

/** 年月归一：年/月 → YYYY-MM；非法返回 null */
function normYm(y, m) {
  const ys = String(y == null ? '' : y).trim();
  const ms = String(m == null ? '' : m).trim();
  if (!/^\d{4}$/.test(ys) || !/^(0?[1-9]|1[0-2])$/.test(ms)) return null;
  return `${ys}-${String(Number(ms)).padStart(2, '0')}`;
}

/** 文本取年月：2026-12 / 2026-12-22 / 2026年12月 → 2026-12；取不到返回 null */
function ymFromText(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const m = /^(\d{4})\D{0,2}(\d{1,2})/.exec(s);
  return m ? normYm(m[1], m[2]) : null;
}

/** yearMonth 派生（2026-12-29）：fields → year+month → dateFields → 单据日期（businessDate/completedAt） */
function yearMonthOf(def, fx, row) {
  for (const k of (def.fields || [])) {
    const raw = fx.fields.get(String(k));
    if (raw == null) continue;
    const v = ymFromText(raw);
    if (v) return v;
  }
  const ys = Array.isArray(def.yearFields) ? def.yearFields : [];
  const ms = Array.isArray(def.monthFields) ? def.monthFields : [];
  for (let i = 0; i < ys.length && ms.length; i++) {
    const y = fx.fields.get(String(ys[i]));
    const m = fx.fields.get(String(ms[Math.min(i, ms.length - 1)]));
    if (y == null || m == null) continue;
    const v = normYm(String(y).trim(), String(m).trim());
    if (v) return v;
  }
  for (const k of (def.dateFields || [])) {
    const raw = fx.fields.get(String(k));
    if (raw == null) continue;
    const v = ymFromText(raw);
    if (v) return v;
  }
  for (const k of ['businessDate', 'completedAt']) {
    const v = ymFromText(row && row[k]);
    if (v) return v;
  }
  return null;
}

/** monthNumber 派生（2026-12-29）：月份数字（去前导零），fields → dateFields → 单据日期 */
function monthNumberOf(def, fx, row) {
  const fromText = (raw) => {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    if (/^(0?[1-9]|1[0-2])$/.test(s)) return String(Number(s));
    const ym = ymFromText(s);
    return ym ? String(Number(ym.slice(-2))) : null;
  };
  for (const k of (def.fields || [])) {
    const raw = fx.fields.get(String(k));
    if (raw == null) continue;
    const v = fromText(raw);
    if (v) return v;
  }
  for (const k of (def.dateFields || [])) {
    const raw = fx.fields.get(String(k));
    if (raw == null) continue;
    const v = fromText(raw);
    if (v) return v;
  }
  for (const k of ['businessDate', 'completedAt']) {
    const v = fromText(row && row[k]);
    if (v) return v;
  }
  return null;
}

/** subtableField 派生（2026-12-29）：子表首行某列（extra.subtables = { 表名: [ {列: 值} ] }） */
function subtableValueOf(def, extra) {
  const subs = extra && extra.subtables;
  if (!subs || typeof subs !== 'object') return null;
  const list = subs[String(def.subtable || '')];
  if (!Array.isArray(list)) return null;
  const field = String(def.subtableField || '');
  for (const rec of list) {
    if (!rec || typeof rec !== 'object') continue;
    const v = rec[field];
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return null;
}

/**
 * @param {object} row oa-docs 列表行（需 processType/processLabel/applicant/amountCents/project/reportType/counterparty/reasonLabel/status 等）
 * @param {Array} rawFields 该单据 v3_oa_document_field 原始行 [{field_key, field_name, field_value}]
 * @param {object} R cfg.rules
 * @param {{invoiceSeller?:string|null, book?:string|null}} [extra]
 * @returns {{listFields:object, listText:string, summary:string|null}}
 */
function listFieldsOf(row, rawFields, R, extra = {}) {
  const L = need(R.oaFlowLayout, W);
  const pt = String((row && (row.processType || row.process_type)) || '');
  const defs = (L.listColumns || {})[pt] || [];
  const fx = indexFields(rawFields, R);
  const fees = pt === 'receipt' ? receiptFees(row, fx, R, extra) : null;
  const listFields = {};
  const parts = [];
  for (const d of defs) {
    const key = String(d.key || '');
    if (!key) continue;
    let val = null;
    if (d.derive === 'reportType') val = cleanText(row.reportType, R);
    else if (d.derive === 'counterparty') val = cleanText(row.counterparty, R);
    else if (d.derive === 'invoiceSeller') val = cleanText(extra.invoiceSeller, R);
    else if (d.derive === 'receiptPlatformFee') val = fees ? fees.platform : null;
    else if (d.derive === 'receiptOrgFee') val = fees ? fees.org : null;
    else if (d.derive === 'reviewContractNo') val = cleanText(extra.reviewContractNo, R);
    else if (d.derive === 'subtableField') val = cleanText(subtableValueOf(d, extra), R);
    else if (d.derive === 'yearMonth') val = cleanText(yearMonthOf(d, fx, row), R);
    else if (d.derive === 'monthNumber') val = cleanText(monthNumberOf(d, fx, row), R);
    if (val == null && Array.isArray(d.fields)) {
      for (const k of d.fields) {
        const raw = fx.fields.get(String(k));
        if (raw == null) continue;
        if (d.type === 'money') { const c = centsOf(raw); if (c != null) { val = c; break; } }
        else { const s = cleanText(raw, R); if (s) { val = s; break; } }
      }
    }
    if (val == null && d.fallbackField) {
      const raw = fx.fields.get(String(d.fallbackField));
      if (raw != null) { const s = cleanText(raw, R); if (s) val = s; }
    }
    if (val == null && typeof d.titlePattern === 'string' && d.titlePattern) {
      const m = re(d.titlePattern).exec(String((row && row.title) || ''));
      if (m && m[1]) val = cleanText(m[1], R);
    }
    if (val == null && Array.isArray(d.titleKeywords)) {
      const title = String((row && row.title) || '');
      for (const kw of d.titleKeywords) {
        if (!kw || !kw.contains) continue;
        if (title.includes(String(kw.contains))) { const s = cleanText(kw.value, R); if (s) { val = s; break; } }
      }
    }
    if (val == null && d.fallback === 'applicant') val = cleanText(row.applicant, R);
    if (val != null && d.type !== 'money' && d.suffix) val = String(val) + String(d.suffix);
    listFields[key] = val == null ? null : val;
    if (val != null && d.type !== 'money' && parts.length < 3) parts.push(String(val));
  }
  // 全部视图摘要：账务类用本类型文本关键字段；非账务类用业务信息列（documentColumns）里非金额/非人/非日期的字段
  let sumParts = parts;
  if (!defs.length) {
    sumParts = [];
    if ((L.documentTypes || []).map(String).includes(pt)) {
      for (const c of (L.documentColumns || [])) {
        if (!c || c.type === 'money' || c.type === 'date') continue;
        const k = String(c.key || '');
        if (k === 'applicant' || k === 'completedAt') continue;
        const v = cleanText(row[k], R);
        if (v && sumParts.length < 3) sumParts.push(v);
      }
    }
  }
  const label = cleanText(row.processLabel, R) || cleanText(row.processType, R) || '';
  const summary = [label, ...sumParts].filter(Boolean).join(' · ') || null;
  const listText = Object.values(listFields).filter(v => typeof v === 'string' && v).join(' ');
  return { listFields, listText, summary };
}

module.exports = { cleanText, stripPrefix, centsOf, listFieldsOf, _internal: { indexFields, receiptFees, yearMonthOf, monthNumberOf, subtableValueOf } };
