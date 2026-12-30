'use strict';
/**
 * 月结办理 · 取数与对账口径（纯函数，不读库/不连外部）
 *   输入 rows = v3_ncc_balance 当期行 {code,name,dr,cr,ed,ec} + rules/closing-steps.json
 *   输出 4 类手工结转草稿（材料出库/结转社保/结转工资社保/计提税金及附加所得税）的精确行与阻断。
 * 口径（2026-12-22 用户确认）：
 *   - 材料出库：1403 只入不出时，按 140301/140302 本期借方发生额（入库额）全额出库到 55010101，期末归零；
 *   - 结转社保：借 221104 / 贷 22410601/02/03（各明细期末借方余额）；
 *   - 结转工资社保（一张合一）：借 5501070101 = 221101期末借余 + 社保金额；贷 221101 221101期末借余、贷 221104 社保金额；
 *   - 计提税金：借 640301 = 222102+03+04 期末借方余额；借 680101 = 222109 期末借方余额；贷各明细（附加税三明细带项目辅助）；
 *   - 222102–222109 期末必须归零，不允许带余额月结。
 */
const VERSION = 'closing-plan-v1';
const stepCfgOf = (cfg) => (cfg && cfg.rules && cfg.rules.closingSteps) || {};
const bookCfgOf = (cfg, book) => ((stepCfgOf(cfg).books || {})[book]) || null;

const yuan = c => (Number(c || 0) / 100).toFixed(2);
const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);

function indexRows(rows) {
  const m = new Map();
  for (const r of rows || []) {
    const code = String(r.code || r.subject_code || '');
    if (!code) continue;
    m.set(code, {
      code,
      name: r.name || r.subject_name || code,
      dr: Number(r.dr != null ? r.dr : r.debit_cents) || 0,
      cr: Number(r.cr != null ? r.cr : r.credit_cents) || 0,
      ed: Number(r.ed != null ? r.ed : r.end_debit_cents) || 0,
      ec: Number(r.ec != null ? r.ec : r.end_credit_cents) || 0,
    });
  }
  return m;
}

function rowOf(map, code) {
  const r = map.get(String(code));
  return r || { code: String(code), name: String(code), dr: 0, cr: 0, ed: 0, ec: 0 };
}
const netEnd = (map, code) => { const r = rowOf(map, code); return r.ed - r.ec; };

function leafCodes(rows, prefix) {
  const codes = (rows || []).map(r => String(r.code || r.subject_code || '')).filter(c => c.startsWith(prefix));
  const uniq = [...new Set(codes)];
  return uniq.filter(c => !uniq.some(x => x !== c && x.startsWith(c)));
}

/** 子树期末净额：有父行用父行，否则只加叶子（避免父子重复相加） */
function netOfPrefix(rows, prefix) {
  const exact = (rows || []).find(r => String(r.code || r.subject_code) === prefix);
  if (exact) return (Number(exact.ed != null ? exact.ed : exact.end_debit_cents) || 0)
    - (Number(exact.ec != null ? exact.ec : exact.end_credit_cents) || 0);
  const by = indexRows(rows);
  return sum(leafCodes(rows, prefix), c => netEnd(by, c));
}

function mkLine(side, code, name, amountCents, summary, aux) {
  return {
    side, subjectCode: String(code), subjectName: String(name || code),
    summary: String(summary || ''), amountCents: Math.round(Number(amountCents) || 0),
    aux: aux && Object.keys(aux).length ? aux : {}, cf: null,
  };
}
function numberLines(lines) { lines.forEach((l, i) => { l.no = i + 1; }); return lines; }

function manualStepDefs(cfg, book) {
  const bc = bookCfgOf(cfg, book);
  if (!bc) return [];
  return (bc.steps || []).filter(s => s.kind === 'manual');
}

function computeMaterial({ cfg, book, rows, map, names, step }) {
  const bc = bookCfgOf(cfg, book) || {};
  const mc = bc.material || {};
  const blockers = [];
  const prefix = mc.inventoryPrefix || '1403';
  const details = mc.inventoryDetails || [];
  const target = mc.targetDebit || '55010101';
  const leaves = leafCodes(rows, prefix);
  const drTotal = sum(leaves, c => rowOf(map, c).dr);
  const crTotal = sum(leaves, c => rowOf(map, c).cr);
  const endNet = netOfPrefix(rows, prefix);
  const opening = endNet - (drTotal - crTotal);
  const base = { key: step.key, label: step.label, kind: 'manual', summary: step.summary, sourceType: step.sourceType, applicable: false, amountCents: 0, lines: [], blockers, notes: [], skipReason: null };

  if (endNet === 0 && crTotal === 0 && drTotal === 0) { base.skipReason = `${prefix} 期末无余额、本期无发生`; return base; }
  if (endNet === 0 && crTotal > 0) { base.skipReason = `${prefix} 期末已归零（本期已有出库/结转发生）`; return base; }
  if (endNet !== 0 && crTotal > 0) {
    blockers.push(`${prefix} 期末余额 ${yuan(endNet)} 且本期已有贷方发生 ${yuan(crTotal)}（可能部分出库），不自动再出库，请人工核对`);
    return base;
  }
  if (drTotal <= 0) {
    blockers.push(`${prefix} 期末余额 ${yuan(endNet)} 但本期无借方入库发生（可能上期遗留），请先人工处理`);
    return base;
  }
  if (opening !== 0) {
    blockers.push(`${prefix} 期初余额 ${yuan(opening)}（上期未结清），先处理上期再按本期入库全额出库`);
    return base;
  }
  if (endNet !== drTotal) {
    blockers.push(`${prefix} 期末余额 ${yuan(endNet)} 与本期明细入库合计 ${yuan(drTotal)} 不一致，请人工核对`);
    return base;
  }
  const lines = [];
  lines.push(mkLine('debit', target, names[target] || target, drTotal, step.summary));
  for (const c of details) {
    const amt = rowOf(map, c).dr;
    if (amt > 0) lines.push(mkLine('credit', c, names[c] || rowOf(map, c).name, amt, step.summary));
  }
  const creditSum = sum(lines.filter(l => l.side === 'credit'), l => l.amountCents);
  if (creditSum !== drTotal) {
    blockers.push(`${prefix} 明细贷方合计 ${yuan(creditSum)} ≠ 入库合计 ${yuan(drTotal)}（明细科目配置不全？）`);
    return base;
  }
  base.applicable = true; base.amountCents = drTotal; base.lines = numberLines(lines);
  base.notes.push(`按 ${details.join('+')} 本期借方发生额 ${yuan(drTotal)} 全额出库`);
  return base;
}

function socialAmounts({ cfg, book, map }) {
  const bc = bookCfgOf(cfg, book) || {};
  const sc = bc.social || {};
  const details = sc.withholdDetails || [];
  const out = { details: [], total: 0, blockers: [] };
  for (const c of details) {
    const n = netEnd(map, c);
    if (n < 0) out.blockers.push(`代扣款 ${c} 期末为贷方余额 ${yuan(-n)}（异常），请人工核对`);
    else if (n > 0) out.details.push({ code: c, amountCents: n });
  }
  out.total = sum(out.details, x => x.amountCents);
  return out;
}

function computeSocial({ cfg, book, map, names, step }) {
  const bc = bookCfgOf(cfg, book) || {};
  const sc = bc.social || {};
  const payable = sc.payable || '221104';
  const sa = socialAmounts({ cfg, book, map });
  const blockers = [...sa.blockers];
  const base = { key: step.key, label: step.label, kind: 'manual', summary: step.summary, sourceType: step.sourceType, applicable: false, amountCents: 0, lines: [], blockers, notes: [], skipReason: null };
  const payBal = netEnd(map, payable);
  if (payBal !== 0 && sa.total > 0) blockers.push(`${payable} 期末已有余额 ${yuan(payBal)}（应为 0），请人工核对`);
  if (sa.total <= 0) {
    if (payBal !== 0) blockers.push(`${payable} 期末余额 ${yuan(payBal)} 但代扣款明细无待结转额，请人工核对`);
    base.skipReason = '代扣款三明细期末无借方余额（无社保待转）';
    return base;
  }
  if (blockers.length) return base;
  const lines = [];
  lines.push(mkLine('debit', payable, names[payable] || payable, sa.total, step.summary));
  for (const d of sa.details) lines.push(mkLine('credit', d.code, names[d.code] || d.code, d.amountCents, step.summary));
  base.applicable = true; base.amountCents = sa.total; base.lines = numberLines(lines);
  base.notes.push('借 221104 / 贷 22410601、02、03（按明细期末借方余额）');
  return base;
}

function computeWage({ cfg, book, map, names, step, socialStep }) {
  const bc = bookCfgOf(cfg, book) || {};
  const wc = bc.wage || {};
  const target = wc.targetDebit || '5501070101';
  const wagePay = wc.wagePayable || '221101';
  const socialPay = wc.socialPayable || '221104';
  const blockers = [];
  if (socialStep && (socialStep.blockers || []).length) blockers.push('社保结转存在异常，工资社保结转暂不生成');
  const W = netEnd(map, wagePay);
  const A = socialStep ? Number(socialStep.amountCents || 0) : 0;
  const payBal = netEnd(map, socialPay);
  if (W < 0) blockers.push(`${wagePay} 期末为贷方余额 ${yuan(-W)}（异常），请人工核对`);
  if (payBal !== 0 && (W + A) > 0) blockers.push(`${socialPay} 期末已有余额 ${yuan(payBal)}（应为 0），请人工核对`);
  const total = (W > 0 ? W : 0) + A;
  const base = { key: step.key, label: step.label, kind: 'manual', summary: step.summary, sourceType: step.sourceType, applicable: false, amountCents: 0, lines: [], blockers, notes: [], skipReason: null };
  if (total <= 0) {
    base.skipReason = `${wagePay} 与社保均无待结转余额`;
    return base;
  }
  if (blockers.length) return base;
  const lines = [];
  lines.push(mkLine('debit', target, names[target] || target, total, step.summary));
  if (W > 0) lines.push(mkLine('credit', wagePay, names[wagePay] || wagePay, W, step.summary));
  if (A > 0) lines.push(mkLine('credit', socialPay, names[socialPay] || socialPay, A, step.summary));
  base.applicable = true; base.amountCents = total; base.lines = numberLines(lines);
  base.notes.push(`借 ${target} ${yuan(total)} = 221101期末发放 ${yuan(Math.max(0, W))} + 社保结转 ${yuan(A)}；贷 ${wagePay} ${yuan(Math.max(0, W))} + 贷 ${socialPay} ${yuan(A)}`);
  return base;
}

function computeTax({ cfg, book, rows, map, names, step, projectName }) {
  const bc = bookCfgOf(cfg, book) || {};
  const tc = bc.tax || {};
  const accrualDebit = tc.accrualDebit || '640301';
  const incomeTaxDebit = tc.incomeTaxDebit || '680101';
  const surchargeCodes = tc.surchargeCodes || [];
  const incomeTaxCode = tc.incomeTaxCode || '222109';
  const [lo, hi] = tc.range || ['222102', '222109'];
  const auxCodes = new Set(tc.projectAuxCodes || []);
  const blockers = [];
  const base = { key: step.key, label: step.label, kind: 'manual', summary: step.summary, sourceType: step.sourceType, applicable: false, amountCents: 0, lines: [], blockers, notes: [], skipReason: null };

  const supported = new Set([...surchargeCodes, incomeTaxCode]);
  const inRange = rows.filter(r => {
    const c = String(r.code || r.subject_code || '');
    if (c < lo || c > hi) return false;
    const siblings = rows.map(x => String(x.code || x.subject_code || ''));
    return !siblings.some(x => x !== c && x.startsWith(c));
  });
  for (const r of inRange) {
    const c = String(r.code || r.subject_code || '');
    const n = Number(r.ed != null ? r.ed : r.end_debit_cents) - Number(r.ec != null ? r.ec : r.end_credit_cents);
    if (n !== 0 && !supported.has(c)) blockers.push(`应交税费 ${c} 期末余额 ${yuan(n)} 不在自动计提范围（只支持 ${[...supported].join('/')}），请人工处理`);
  }
  const amounts = {};
  for (const c of [...surchargeCodes, incomeTaxCode]) {
    const n = netEnd(map, c);
    if (n < 0) blockers.push(`应交税费 ${c} 期末为贷方余额 ${yuan(-n)}（异常），请人工核对`);
    else if (n > 0) amounts[c] = n;
  }
  const surCharge = sum(surchargeCodes.filter(c => amounts[c] > 0), c => amounts[c]);
  const incomeTax = amounts[incomeTaxCode] > 0 ? amounts[incomeTaxCode] : 0;
  if (surchargeCodes.some(c => amounts[c] > 0) && !projectName) blockers.push('附加税科目需项目辅助核算，但取不到本账簿项目名称');
  if (blockers.length) return base;
  if (surchargeSum(surchargeCodes, amounts) === 0 && incomeTax === 0) {
    base.skipReason = '应交税费 222102–222109 期末无借方余额（无需计提）';
    return base;
  }
  const lines = [];
  if (surchargeSum(surchargeCodes, amounts) > 0) lines.push(mkLine('debit', accrualDebit, names[accrualDebit] || accrualDebit, surchargeSum(surchargeCodes, amounts), step.summary));
  if (incomeTax > 0) lines.push(mkLine('debit', incomeTaxDebit, names[incomeTaxDebit] || incomeTaxDebit, incomeTax, step.summary));
  for (const c of surchargeCodes) if (amounts[c] > 0) lines.push(mkLine('credit', c, names[c] || c, amounts[c], step.summary, auxCodes.has(c) ? { project: projectName } : null));
  if (incomeTax > 0) lines.push(mkLine('credit', incomeTaxCode, names[incomeTaxCode] || incomeTaxCode, incomeTax, step.summary));
  base.applicable = true;
  base.amountCents = surchargeSum(surchargeCodes, amounts) + incomeTax;
  base.lines = numberLines(lines);
  base.notes.push(`附加税 ${yuan(surchargeSum(surchargeCodes, amounts))}（${surchargeCodes.filter(c => amounts[c] > 0).map(c => `${c}:${yuan(amounts[c])}`).join('、')}）+ 所得税 ${yuan(incomeTax)}；按期末借方余额计提至归零`);
  return base;
}
function surchargeSum(codes, amounts) { return codes.reduce((s, c) => s + (amounts[c] > 0 ? amounts[c] : 0), 0); }

/**
 * 生成 4 类手工草稿方案（按 config 中 manual 步骤顺序返回）
 * @param {{cfg:object, book:string, period:string, rows:Array, names?:object, projectName?:string}} ctx
 */
function manualPlan({ cfg, book, rows, names = {}, projectName = '' }) {
  const bc = bookCfgOf(cfg, book);
  if (!bc) return { version: VERSION, ok: false, steps: [], blockers: [`账簿 ${book} 未配置月结规则`] };
  const map = indexRows(rows);
  const nameOf = c => names[c] || rowOf(map, c).name || c;
  const allNames = {};
  for (const c of new Set([
    ...map.keys(),
    ...Object.values(bc.material || {}).flatMap(v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v : [])),
    ...Object.values(bc.social || {}).flatMap(v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v : [])),
    ...Object.values(bc.wage || {}).flatMap(v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v : [])),
    ...Object.values(bc.tax || {}).flatMap(v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v : [])),
  ])) allNames[c] = nameOf(c);
  const steps = [];
  const socialStep = () => steps.find(s => s && s.rule === 'social');
  for (const def of manualStepDefs(cfg, book)) {
    let s;
    if (def.rule === 'material') s = computeMaterial({ cfg, book, rows, map, names: allNames, step: def });
    else if (def.rule === 'social') s = computeSocial({ cfg, book, map, names: allNames, step: def });
    else if (def.rule === 'wage') s = computeWage({ cfg, book, map, names: allNames, step: def, socialStep: socialStep() });
    else if (def.rule === 'tax') s = computeTax({ cfg, book, rows, map, names: allNames, step: def, projectName });
    else s = { key: def.key, label: def.label, kind: 'manual', summary: def.summary, sourceType: def.sourceType, applicable: false, amountCents: 0, lines: [], blockers: [`未知规则 ${def.rule}`], notes: [], skipReason: null };
    s.rule = def.rule;
    steps.push(s);
  }
  const blockers = steps.flatMap(s => s.blockers || []);
  return { version: VERSION, ok: blockers.length === 0, steps, blockers };
}

/** 5501 每个成对明细（父级=末级科目码去末两位）期末净额 */
function pairDiffsEnd(rows) {
  const map = indexRows(rows);
  const leaves = leafCodes(rows, '5501').filter(c => c.length > 6);
  const out = {};
  for (const c of leaves) {
    const p = c.slice(0, -2);
    out[p] = (out[p] || 0) + netEnd(map, c);
  }
  for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
  return out;
}
/** 5501 每个成对明细本期发生额差（借方-贷方），用于定位哪个月新增的差异 */
function pairDiffsCurrent(rows) {
  const map = indexRows(rows);
  const leaves = leafCodes(rows, '5501').filter(c => c.length > 6);
  const out = {};
  for (const c of leaves) {
    const p = c.slice(0, -2);
    const r = map.get(c) || { dr: 0, cr: 0 };
    out[p] = (out[p] || 0) + (r.dr - r.cr);
  }
  for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
  return out;
}
/** 5xx/6xx 一级科目（4 位）净额不为 0 的项 */
function fiveSixTop(rows) {
  const map = indexRows(rows);
  const tops = [...new Set(rows.map(r => String(r.code || r.subject_code || '')).filter(c => /^[56]/.test(c) && c.length === 4))];
  const bad = [];
  for (const c of tops) {
    let net;
    const exact = map.get(c);
    if (exact) net = exact.ed - exact.ec;
    else net = sum(leafCodes(rows, c), x => netEnd(map, x));
    if (net !== 0) bad.push({ code: c, name: (exact && exact.name) || c, net });
  }
  return bad;
}
/** 应交税费 222102–222109 范围叶子非零 */
function taxRangeNonzero(rows) {
  const map = indexRows(rows);
  const out = [];
  for (const r of rows) {
    const c = String(r.code || r.subject_code || '');
    if (!/^2221(0[2-9])\d*$/.test(c)) continue;
    const siblings = rows.map(x => String(x.code || x.subject_code || ''));
    if (siblings.some(x => x !== c && x.startsWith(c))) continue;
    const n = netEnd(map, c);
    if (n !== 0) out.push({ code: c, name: rowOf(map, c).name, net: n });
  }
  return out;
}

/** 遗留调整配置（规则文件 legacyAdjust） + 校验：上期各 5501 成对差异必须与调整完全抵消 */
function legacyFor(cfg, book, period) {
  const la = stepCfgOf(cfg).legacyAdjust && stepCfgOf(cfg).legacyAdjust[book] && stepCfgOf(cfg).legacyAdjust[book][period];
  return la || null;
}
function validateLegacyAgainstPrior(cfg, book, period, priorRows) {
  const adj = legacyFor(cfg, book, period);
  const prior = pairDiffsEnd(priorRows || []);
  if (!adj) return { has: false, ok: Object.keys(prior).length === 0, adj: null, prior, message: Object.keys(prior).length ? `上期 5501 成对未归零：${Object.entries(prior).map(([k, v]) => `${k}:${yuan(v)}`).join('、')}（无遗留调平配置）` : '' };
  const effect = {};
  for (const [code, delta] of Object.entries(adj.creditDeltas || {})) {
    const c = String(code); if (!c.startsWith('5501') || c.length <= 6) continue;
    const p = c.slice(0, -2); effect[p] = (effect[p] || 0) - Number(delta || 0); // 贷方增加 delta → 成对净额减少 delta
  }
  for (const [code, delta] of Object.entries(adj.debitDeltas || {})) {
    const c = String(code); if (!c.startsWith('5501') || c.length <= 6) continue;
    const p = c.slice(0, -2); effect[p] = (effect[p] || 0) + Number(delta || 0);
  }
  const pairs = new Set([...Object.keys(prior), ...Object.keys(effect)]);
  const bad = [];
  for (const p of pairs) if ((prior[p] || 0) + (effect[p] || 0) !== 0) bad.push(`${p}: 上期 ${yuan(prior[p] || 0)} + 调整 ${yuan(effect[p] || 0)} ≠ 0`);
  return { has: true, ok: bad.length === 0, adj, prior, effect, message: bad.length ? `遗留调平配置与上期成对差异不匹配：${bad.join('；')}` : '' };
}

module.exports = {
  VERSION, indexRows, rowOf, netEnd, leafCodes, netOfPrefix, yuan,
  manualPlan, pairDiffsEnd, pairDiffsCurrent, fiveSixTop, taxRangeNonzero,
  legacyFor, validateLegacyAgainstPrior,
};
