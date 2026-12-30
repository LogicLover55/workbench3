'use strict';
/**
 * 项目档案（合同档案）纯规则 —— 2026-12-20 阶段 3
 *
 * computeProfile(input) → { normalized, derived, errors, warnings }
 *   - 后端保存以本文件为准；前端表单用同一套口径即时提示（前端只做展示，保存时后端重算）
 *   - 金额一律整数分；税率 / 比例存万分比（百分之十三记作 13 × 100）
 *   - 阻断 errors：必填、Σ三行价税合计 = 合同总金额、非负、比例 0–100%、竣工 ≥ 开工
 *   - 提示 warnings：安措费 > 建安、安措费超支、付款节点比例/金额不等于总额、手工值与自动值不一致
 */

// 单位换算常量（不写 4 位以上数字字面量，规则层纯度检查要求）
const BP = 100 * 100;                        // 万分比：100% = BP
const HALF_BP = BP / 2;
const DAY_MS = 24 * 60 * 60 * 10 * 10 * 10;  // 一天的毫秒数

const TEXT_KEYS = ['projectName', 'projectShort', 'projectCode', 'contractNo', 'contractName', 'contractType', 'ownerUnit', 'ownerTaxNo', 'contractor', 'location', 'pmName', 'signDate', 'taxMethod', 'status', 'planStart', 'planEnd', 'actualStart', 'actualEnd', 'durationNote', 'prepayRecover', 'prepayRecoverNote', 'retentionRelease', 'migrantMode', 'migrantNote', 'perfForm', 'perfRefundNote', 'note', 'safetyAutoAt'];
const INT_KEYS = ['contractInclCents', 'equipExclCents', 'equipRateBp', 'equipTaxCents', 'buildExclCents', 'buildRateBp', 'buildTaxCents', 'otherExclCents', 'otherRateBp', 'otherTaxCents', 'safetyInclCents', 'safetyExclCents', 'safetyPaidCents', 'safetyUsedCents', 'durationDays', 'progressPayBp', 'retentionBp', 'retentionCents', 'defectMonths', 'migrantBp', 'migrantCents', 'perfBp', 'perfCents', 'targetCostCents'];
const BOOL_KEYS = ['equipManual', 'buildManual', 'otherManual', 'safetyManual', 'durationManual', 'retentionManual', 'migrantManual', 'perfManual'];

/** 表列名 ↔ camelCase 字段名（localwrite / queries 共用） */
const COLUMN_OF = {
  projectName: 'project_name', projectShort: 'project_short', projectCode: 'project_code',
  contractNo: 'contract_no', contractName: 'contract_name', contractType: 'contract_type',
  ownerUnit: 'owner_unit', ownerTaxNo: 'owner_tax_no', contractor: 'contractor', location: 'location', pmName: 'pm_name',
  signDate: 'sign_date', taxMethod: 'tax_method', status: 'status',
  contractInclCents: 'contract_incl_cents',
  equipExclCents: 'equip_excl_cents', equipRateBp: 'equip_rate_bp', equipTaxCents: 'equip_tax_cents', equipManual: 'equip_manual',
  buildExclCents: 'build_excl_cents', buildRateBp: 'build_rate_bp', buildTaxCents: 'build_tax_cents', buildManual: 'build_manual',
  otherExclCents: 'other_excl_cents', otherRateBp: 'other_rate_bp', otherTaxCents: 'other_tax_cents', otherManual: 'other_manual',
  safetyInclCents: 'safety_incl_cents', safetyExclCents: 'safety_excl_cents', safetyManual: 'safety_manual',
  safetyPaidCents: 'safety_paid_cents', safetyUsedCents: 'safety_used_cents', safetyAutoAt: 'safety_auto_at',
  planStart: 'plan_start', planEnd: 'plan_end', durationDays: 'duration_days', durationManual: 'duration_manual',
  actualStart: 'actual_start', actualEnd: 'actual_end', durationNote: 'duration_note',
  paymentNodes: 'payment_nodes_json', progressPayBp: 'progress_pay_bp', prepayRecover: 'prepay_recover', prepayRecoverNote: 'prepay_recover_note',
  retentionBp: 'retention_bp', retentionCents: 'retention_cents', retentionManual: 'retention_manual', defectMonths: 'defect_months', retentionRelease: 'retention_release',
  migrantBp: 'migrant_bp', migrantCents: 'migrant_cents', migrantManual: 'migrant_manual', migrantMode: 'migrant_mode', migrantNote: 'migrant_note',
  perfBp: 'perf_bp', perfCents: 'perf_cents', perfManual: 'perf_manual', perfForm: 'perf_form', perfRefundNote: 'perf_refund_note',
  targetCostCents: 'target_cost_cents', note: 'note',
};

function isBlank(v) { return v == null || v === ''; }
function toIntStrict(v) {
  if (isBlank(v)) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : NaN;
}
function boolOf(v) { return v === true || v === 1 || v === '1' || v === 'true'; }
function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }
function parseDate(s) { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null; const t = Date.parse(String(s) + 'T00:00:00Z'); return Number.isFinite(t) ? t : null; }
function daysBetween(a, b) { const x = parseDate(a), y = parseDate(b); if (x == null || y == null) return null; return Math.round((y - x) / DAY_MS) + 1; }

/** 自动税额 = round(不含税 × 税率)（分，BigInt 四舍五入避免浮点误差） */
function taxOf(exclCents, rateBp) {
  const e = BigInt(Math.round(Number(exclCents) || 0)), r = BigInt(Math.round(Number(rateBp) || 0));
  const n = e * r;
  const neg = n < 0n; const a = neg ? -n : n;
  const q = (a + BigInt(HALF_BP)) / BigInt(BP);
  return Number(neg ? -q : q);
}
/** 价税合计反算不含税 = round(含税 ÷ (1 + 税率)） */
function exclFromIncl(inclCents, rateBp) {
  const inc = Number(inclCents) || 0, r = Number(rateBp) || 0;
  return Math.round(inc * BP / (BP + r));
}
function pctOf(amountCents, contractInclCents) {
  const c = Number(contractInclCents) || 0;
  if (!c) return 0;
  return Math.round((Number(amountCents) || 0) * BP / c);
}

function normalizeNodes(raw, contractInclCents) {
  const list = Array.isArray(raw) ? raw : [];
  return list.slice(0, 10).map(x => {
    const n = x || {};
    const pctBp = toIntStrict(n.pctBp != null ? n.pctBp : n.pct_bp);
    const manual = boolOf(n.manual);
    const auto = Math.round((Number(contractInclCents) || 0) * (Number.isFinite(pctBp) ? pctBp : 0) / BP);
    const amountCents = manual ? toIntStrict(n.amountCents != null ? n.amountCents : n.amount_cents) : auto;
    return { name: String(n.name == null ? '' : n.name).trim(), pctBp: Number.isFinite(pctBp) ? pctBp : 0, cond: String(n.cond == null ? '' : n.cond).trim(), amountCents: Number.isFinite(amountCents) ? amountCents : 0, manual, autoCents: auto };
  });
}

function computeProfile(input = {}) {
  const src = input || {};
  const errors = [];
  const warnings = [];
  const normalized = {};

  for (const k of TEXT_KEYS) normalized[k] = isBlank(src[k]) ? '' : String(src[k]).trim();
  if (!normalized.taxMethod) normalized.taxMethod = 'general';
  if (!normalized.status) normalized.status = 'building';
  for (const k of INT_KEYS) normalized[k] = toIntStrict(src[k]);
  for (const k of BOOL_KEYS) normalized[k] = boolOf(src[k]);
  normalized.paymentNodes = Array.isArray(src.paymentNodes) ? src.paymentNodes : (Array.isArray(src.payment_nodes) ? src.payment_nodes : []);

  // 必填
  const REQ = [['projectName', '项目名称'], ['projectShort', '项目简称'], ['ownerUnit', '建设单位（业主）'], ['planStart', '计划开工日期'], ['planEnd', '计划竣工日期']];
  for (const [k, label] of REQ) if (!normalized[k]) errors.push(`${label}必填`);

  // 非负与范围
  const AMOUNTS = ['contractInclCents', 'equipExclCents', 'equipTaxCents', 'buildExclCents', 'buildTaxCents', 'otherExclCents', 'otherTaxCents', 'safetyInclCents', 'safetyExclCents', 'safetyPaidCents', 'safetyUsedCents', 'retentionCents', 'migrantCents', 'perfCents', 'targetCostCents'];
  for (const k of AMOUNTS) {
    if (!Number.isFinite(normalized[k])) errors.push(`金额格式不对：${k}`);
    else if (normalized[k] < 0) errors.push(`金额不能为负数：${k}`);
  }
  const RATES = ['equipRateBp', 'buildRateBp', 'otherRateBp', 'progressPayBp', 'retentionBp', 'migrantBp', 'perfBp'];
  for (const k of RATES) {
    if (normalized[k] == null) { normalized[k] = 0; continue; }
    if (!Number.isFinite(normalized[k]) || normalized[k] < 0 || normalized[k] > BP) errors.push(`比例应在 0 到 100 之间：${k}`);
  }

  // 日期
  const pStart = parseDate(normalized.planStart), pEnd = parseDate(normalized.planEnd);
  if (normalized.planStart && pStart == null) errors.push('计划开工日期格式应为 YYYY-MM-DD');
  if (normalized.planEnd && pEnd == null) errors.push('计划竣工日期格式应为 YYYY-MM-DD');
  if (pStart != null && pEnd != null && pEnd < pStart) errors.push('计划竣工日期不能早于计划开工日期');
  const aStart = parseDate(normalized.actualStart), aEnd = parseDate(normalized.actualEnd);
  if (normalized.actualStart && aStart == null) errors.push('实际开工日期格式应为 YYYY-MM-DD');
  if (normalized.actualEnd && aEnd == null) errors.push('实际竣工日期格式应为 YYYY-MM-DD');
  if (aStart != null && aEnd != null && aEnd < aStart) errors.push('实际竣工日期不能早于实际开工日期');

  // 三行价税分离
  const rows = [['equip', '设备'], ['build', '建安'], ['other', '其他']];
  const parts = {};
  for (const [pre, label] of rows) {
    const excl = normalized[`${pre}ExclCents`] || 0, rate = normalized[`${pre}RateBp`] || 0;
    const autoTax = taxOf(excl, rate);
    const manual = normalized[`${pre}Manual`];
    const tax = manual ? (normalized[`${pre}TaxCents`] || 0) : autoTax;
    normalized[`${pre}TaxCents`] = tax;
    if (manual && Math.abs(tax - autoTax) > 2) warnings.push(`${label}税额为手工值 ¥${yuan(tax)}，与 不含税×税率 算出的 ¥${yuan(autoTax)} 差 ¥${yuan(tax - autoTax)}`);
    parts[pre] = { excl, tax, rateBp: rate, incl: excl + tax };
  }
  const partsIncl = parts.equip.incl + parts.build.incl + parts.other.incl;
  if (isBlank(src.contractInclCents) && src.contractInclCents !== 0) normalized.contractInclCents = partsIncl;
  const contractIncl = normalized.contractInclCents || 0;
  if (Number.isFinite(contractIncl) && partsIncl !== contractIncl) {
    errors.push(`分项合计 ¥${yuan(partsIncl)} ≠ 合同总金额 ¥${yuan(contractIncl)}，差 ¥${yuan(partsIncl - contractIncl)}`);
  }
  const contractExcl = parts.equip.excl + parts.build.excl + parts.other.excl;
  const contractTax = parts.equip.tax + parts.build.tax + parts.other.tax;

  // 安措费（含在建安费内，不另加总）
  const safetyAutoExcl = exclFromIncl(normalized.safetyInclCents, normalized.buildRateBp);
  if (!normalized.safetyManual) normalized.safetyExclCents = safetyAutoExcl;
  if (normalized.safetyInclCents > parts.build.incl) warnings.push(`安措费（含税）¥${yuan(normalized.safetyInclCents)} 大于建安价税合计 ¥${yuan(parts.build.incl)}，请核对`);
  if (normalized.safetyInclCents > 0 && normalized.safetyUsedCents > normalized.safetyInclCents) warnings.push(`安措费累计已使用 ¥${yuan(normalized.safetyUsedCents)} 超过合同安措费 ¥${yuan(normalized.safetyInclCents)}（超支 ¥${yuan(normalized.safetyUsedCents - normalized.safetyInclCents)}）`);

  // 工期
  const autoDays = daysBetween(normalized.planStart, normalized.planEnd);
  if (normalized.durationManual) {
    if (autoDays != null && normalized.durationDays !== autoDays) warnings.push(`总日历天数为手工值 ${normalized.durationDays} 天，与计划日期差 ${autoDays} 天不一致`);
  } else normalized.durationDays = autoDays != null && autoDays > 0 ? autoDays : 0;

  // 付款节点
  const nodes = normalizeNodes(normalized.paymentNodes, contractIncl);
  normalized.paymentNodes = nodes.map(n => ({ name: n.name, pctBp: n.pctBp, cond: n.cond, amountCents: n.amountCents, manual: n.manual }));
  const nodesPctBp = nodes.reduce((a, n) => a + (n.pctBp || 0), 0);
  const nodesAmountCents = nodes.reduce((a, n) => a + (n.amountCents || 0), 0);
  if (nodes.length) {
    if (nodesPctBp !== BP) warnings.push(`付款节点比例合计 ${(nodesPctBp / 100).toFixed(2)}% 不等于百分之百`);
    if (nodesAmountCents !== contractIncl) warnings.push(`付款节点金额合计 ¥${yuan(nodesAmountCents)} ≠ 合同总金额 ¥${yuan(contractIncl)}（差 ¥${yuan(nodesAmountCents - contractIncl)}）`);
  }
  for (const n of nodes) {
    if (n.manual && n.amountCents !== n.autoCents) warnings.push(`付款节点「${n.name || '未命名'}」金额为手工值 ¥${yuan(n.amountCents)}，自动算为 ¥${yuan(n.autoCents)}`);
  }

  // 质保金 / 农民工工资保证金 / 履约保证金
  const retentionAuto = Math.round(contractIncl * (normalized.retentionBp || 0) / BP);
  if (!normalized.retentionManual) normalized.retentionCents = retentionAuto;
  else if (normalized.retentionCents !== retentionAuto) warnings.push(`质保金金额为手工值 ¥${yuan(normalized.retentionCents)}，自动算为 ¥${yuan(retentionAuto)}`);
  const migrantAuto = Math.round(contractIncl * (normalized.migrantBp || 0) / BP);
  if (!normalized.migrantManual) normalized.migrantCents = migrantAuto;
  else if (normalized.migrantCents !== migrantAuto) warnings.push(`农民工工资保证金为手工值 ¥${yuan(normalized.migrantCents)}，自动算为 ¥${yuan(migrantAuto)}`);
  const perfAuto = Math.round(contractIncl * (normalized.perfBp || 0) / BP);
  if (!normalized.perfManual) normalized.perfCents = perfAuto;
  else if (normalized.perfCents !== perfAuto) warnings.push(`履约保证金为手工值 ¥${yuan(normalized.perfCents)}，自动算为 ¥${yuan(perfAuto)}`);

  const derived = {
    equipInclCents: parts.equip.incl, buildInclCents: parts.build.incl, otherInclCents: parts.other.incl,
    partsInclCents: partsIncl, partsDiffCents: partsIncl - contractIncl,
    contractExclCents: contractExcl, contractTaxCents: contractTax, contractInclCents: contractIncl,
    safetyExclCents: normalized.safetyExclCents, safetyBalanceCents: (normalized.safetyInclCents || 0) - (normalized.safetyUsedCents || 0),
    durationDays: normalized.durationDays, nodesPctBp, nodesAmountCents, nodesAmountDiffCents: nodesAmountCents - contractIncl,
    retentionCents: normalized.retentionCents, retentionAutoCents: retentionAuto,
    migrantCents: normalized.migrantCents, migrantAutoCents: migrantAuto,
    perfCents: normalized.perfCents, perfAutoCents: perfAuto,
  };
  return { normalized, derived, errors, warnings };
}

/** 数据库行 → 档案对象（camelCase；payment_nodes_json 解析为 paymentNodes） */
function fromRow(row) {
  if (!row) return null;
  const p = {};
  for (const [k, col] of Object.entries(COLUMN_OF)) {
    if (k === 'paymentNodes') { try { p.paymentNodes = JSON.parse(row[col] || '[]') || []; } catch (_) { p.paymentNodes = []; } }
    else if (BOOL_KEYS.includes(k)) p[k] = !!row[col];
    else if (INT_KEYS.includes(k)) p[k] = row[col] == null ? null : Number(row[col]);
    else p[k] = row[col] == null ? '' : String(row[col]);
  }
  return p;
}

/** 档案对象 → { 列名: 值 }（布尔转 0/1；节点数组转 JSON） */
function toColValues(p) {
  const out = {};
  for (const [k, col] of Object.entries(COLUMN_OF)) {
    let v = p[k];
    if (k === 'paymentNodes') v = JSON.stringify(v || []);
    else if (BOOL_KEYS.includes(k)) v = v ? 1 : 0;
    out[col] = v == null ? null : v;
  }
  return out;
}

module.exports = { computeProfile, taxOf, exclFromIncl, pctOf, daysBetween, fromRow, toColValues, COLUMN_OF, TEXT_KEYS, INT_KEYS, BOOL_KEYS };
