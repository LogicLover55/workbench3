'use strict';
/**
 * OA 单据金额来源（3.0 新增纯函数）
 * 裁决（2026-11-26 11:45，修改 2026-11-25「只认表单字段」）：
 *   按 oa-amount.json#sourceOrder 依次取：
 *     ① 标题金额（oa-amount.json#title：正则、捕获组、取第一个）；
 *     ② 标题无金额 → 表单：amount_source 已是表单（formSourceCodes）的直接采用，其余按 fieldPriority[process_type] 从表单字段取；
 *   都取不到 → 阻断（blockCode），不人工兜底。
 * 裁决（2026-11-26 13:38）：按单据种类（oa-amount.json#kinds）覆盖上面的口径——
 *     携程差旅取表单「总金额合计」、付款（资金计划）取表单「金额」（kinds[].fieldNames 为表单中文字段名，逐字匹配）；
 *     其他类（盘点、外来函等）不需要金额：取不到不阻断，结果为「无需金额」（notRequired，不进异常中心、不计入等数据）；
 *     其余种类取不到金额仍阻断，等用户指定字段（不猜）。
 * 规则层（statusModel）、P4 读模型（readModel）、单据详情三方对比（aggregates）统一调用本函数，不另设口径。
 * 代码里不出现来源码 / 正则 / 字段键字面量，全部来自配置。
 */
const { need, needArr, needObj, needStr, str, parseCents, re } = require('./_kit');

const VERSION = 'oa-amount-v5';
const W = 'oa-amount.json';

/** fields：{field_key: value} 或 [{field_key, field_value}]；同 key 多值取第一个可解析的 */
function fieldValues(fields, labelMap) {
  const out = new Map();
  const put = (k, v) => { if (!k) return; if (!out.has(k)) out.set(k, []); out.get(k).push(v); };
  const keyOf = f => f.field_key || f.key || (labelMap && f.field_name ? labelMap[String(f.field_name).trim()] : null);
  if (Array.isArray(fields)) for (const f of fields) put(keyOf(f), f.field_value ?? f.value);
  else if (fields) for (const [k, v] of Object.entries(fields)) put(k, v);
  return out;
}

/** 表单中文字段名 → 值列表（逐字匹配，去首尾空白）；fields 为 {k:v} 时按键名匹配 */
function fieldValuesByName(fields) {
  const out = new Map();
  const put = (k, v) => { if (!k) return; const n = String(k).trim(); if (!out.has(n)) out.set(n, []); out.get(n).push(v); };
  if (Array.isArray(fields)) for (const f of fields) put(f.field_name || f.name, f.field_value ?? f.value);
  else if (fields) for (const [k, v] of Object.entries(fields)) put(k, v);
  return out;
}

/**
 * 标题金额（整数分）；标题无金额或解析不了 → null
 * @param {string} title
 */
function titleAmount(title, R) {
  const pattern = needStr(R, 'oaAmount.title.pattern', W);
  const flags = String(need(R, 'oaAmount.title.flags', W) || '').replace(/g/g, '');
  const grp = need(R, 'oaAmount.title.group', W);
  const m = String(title == null ? '' : title).match(re(pattern, flags));
  if (!m || m[grp] == null) return null;
  return parseCents(m[grp]);
}

/** 数据库行（oa_document / v3_oa_document）→ amountOf 的入参；各调用方统一走这里 */
function docOf(row) {
  return { processType: row.process_type, title: row.title, amountCents: row.amount_cents, amountSource: row.amount_source, docNo: row.doc_no };
}

/** 单据种类（oa-amount.json#kinds.list，自上而下先命中先用）；未命中 → null（沿用通用口径） */
function kindOf(doc, R) {
  const K = R.oaAmount && R.oaAmount.kinds;
  if (!K) return null;
  for (const k of needArr(R, 'oaAmount.kinds.list', W)) {
    const m = k.match || {};
    if (Array.isArray(m.processTypes) && !m.processTypes.includes(str(doc.processType))) continue;
    const pats = [];
    if (m.docNoPattern) pats.push(re(m.docNoPattern).test(str(doc.docNo)));
    if (m.titlePattern) pats.push(re(m.titlePattern).test(str(doc.title)));
    if (pats.length && !pats.some(Boolean)) continue;
    return k;
  }
  return null;
}

function formTier(doc, fields, R, opt, formCodes, allowed, kind) {
  const storedOk = () => formCodes.includes(str(doc.amountSource)) && doc.amountCents != null && allowed.includes(str(doc.amountSource));
  const stored = () => ({ ok: true, amountCents: doc.amountCents, source: str(doc.amountSource), fieldKey: null, tier: 'form', reason: need(R, 'oaAmount.formStoredLabel', W) });
  if (kind && Array.isArray(kind.fieldNames)) {
    // 种类指定了表单中文字段名（2026-11-26 13:38）：先取指定字段；kind.useStored=true 时再认已入库表单金额
    const vals = fieldValuesByName(fields);
    for (const n of kind.fieldNames) {
      for (const v of vals.get(n) || []) {
        const c = parseCents(v);
        if (c != null) return { ok: true, amountCents: c, source: `${formCodes[0]}:${n}`, fieldKey: n, fieldName: n, tier: 'form', reason: need(R, 'oaAmount.formFieldLabel', W) };
      }
    }
    if (kind.useStored === true && storedOk()) return stored();
    return { miss: `${kind.label}取表单「${kind.fieldNames.join(' / ')}」，表单里没有该字段或值不可解析` };
  }
  if (storedOk()) return stored();
  const prio = needObj(R, 'oaAmount.fieldPriority', W);
  const keys = prio[str(doc.processType)];
  if (!Array.isArray(keys)) return { miss: `流程类型 ${doc.processType || '空'} 未配置表单金额字段优先级` };
  const lf = need(R, 'oaAmount.labelFallback', W) === true;
  if (lf && !opt.labelMap) throw new Error('oa-amount.json#labelFallback=true 时须传入 oa-field-map.json#map（opt.labelMap）');
  const nameOf = k => {   // 原因文案用表单中文标签（oa-field-map 反查第一个标签），界面不出英文键
    if (opt.labelMap) for (const [lbl, key] of Object.entries(opt.labelMap)) if (key === k) return lbl;
    return k;
  };
  const vals = fieldValues(fields, lf ? opt.labelMap : null);
  for (const k of keys) {
    for (const v of vals.get(k) || []) {
      const c = parseCents(v);
      if (c != null) return { ok: true, amountCents: c, source: `${formCodes[0]}:${k}`, fieldKey: k, tier: 'form', reason: need(R, 'oaAmount.formFieldLabel', W) };
    }
  }
  return { miss: keys.length ? `表单缺金额字段（${keys.map(nameOf).join(' / ')}）` : '该类目未配置表单金额字段' };
}

/**
 * @param {{processType, title, amountCents, amountSource, docNo}} doc
 * @param {object|Array} fields 表单字段
 * @param {{labelMap?:object}} opt  oa-field-map.json#map（field_key 为空时按中文标签换算规范键）
 * @returns {{ok:boolean, amountCents:number|null, source:string|null, fieldKey:string|null, tier:string|null, kind:string|null, notRequired?:boolean, code?:string, reason:string}}
 *   ok=false → 阻断（code=blockCode）；ok=true 且 notRequired=true → 无需金额（amountCents=null，不阻断）
 */
function amountOf(doc, fields, R, opt = {}) {
  const allowed = needArr(R, 'oaAmount.allowedSources', W);
  const formCodes = needArr(R, 'oaAmount.formSourceCodes', W);
  const blockCode = need(R, 'oaAmount.blockCode', W);
  const titleCode = need(R, 'oaAmount.title.sourceCode', W);
  const kind = kindOf(doc, R);
  const order = kind && Array.isArray(kind.sourceOrder) ? kind.sourceOrder : needArr(R, 'oaAmount.sourceOrder', W);
  const kk = kind ? kind.key : null;
  const misses = [];
  for (const s of order) {
    if (!allowed.includes(s)) throw new Error(`oa-amount.json#sourceOrder 含未允许的来源 ${s}`);
    if (s === titleCode) {
      const c = titleAmount(doc.title, R);
      if (c != null) return { ok: true, amountCents: c, source: titleCode, fieldKey: null, tier: titleCode, kind: kk, reason: need(R, 'oaAmount.title.label', W) };
      misses.push('标题无金额');
    } else if (formCodes.includes(s)) {
      const r = formTier(doc, fields, R, opt, formCodes, allowed, kind);
      if (r.ok) return { ...r, kind: kk };
      misses.push(r.miss);
    } else throw new Error(`oa-amount.json#sourceOrder 来源 ${s} 未定义取数方式`);
  }
  if (kind && kind.onMissing === 'not_required') {
    const nr = needObj(R, 'oaAmount.notRequired', W);
    return { ok: true, notRequired: true, amountCents: null, source: null, fieldKey: null, tier: need(R, 'oaAmount.notRequired.code', W), kind: kk, code: nr.code,
      reason: `${nr.label}：${kind.label}不需要金额（${misses.join('；')}，不阻断）` };
  }
  return { ok: false, amountCents: null, source: null, fieldKey: null, tier: null, kind: kk, code: blockCode, reason: `${misses.join('；')}，${kind ? '' : '标题与表单均'}取不到金额即阻断` };
}

module.exports = { VERSION, amountOf, fieldValues, fieldValuesByName, titleAmount, docOf, kindOf };
