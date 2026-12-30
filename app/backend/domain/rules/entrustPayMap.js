'use strict';
/**
 * 资金计划 → 委托付款申请（OA 草稿）字段解析与报文构造（纯函数，无 IO）
 *
 * 输入是「页面抽取结果」而不是 HTML：
 *   raw = { defs: [{name, label, businessType}], fields: {name: value}, flags: {flagid: text}, rowIndexes: [n] }
 *   - defs    来自表单内嵌的字段定义 JSON（name/label/businessType），用来按 label 找字段，跨表单版本稳定
 *   - fields  页面上所有 [name^="extendDataFormInfo.value("] 的 value（非空）
 *   - flags   所有 xformflag[flagid] 的可见文本（已剥 <script>），datetime / xform_text / calculate 的真值在这
 *   - rowIndexes 明细表行号（从 0 起）
 *
 * 为什么必须两处都读（实测结论）：
 *   - 同一张计划单里，科目编码在 flags（xformflag 文本）而单位编码在 fields（hidden input）；
 *   - 不同表单版本会把同一字段渲染成 input 或文本节点，只读一种必然漏。
 *
 * 口径全部来自 config/rules/entrust-pay.json（R.entrustPay），代码不写科目码/公司名/字段 id。
 */
const K = require('./_kit');

const C = (R) => K.needObj(R, 'entrustPay', 'rules');
/** 科目码/金额分组的每段位数（2 位科目段、4 位金额组 = SEG*2） */
const SEG = 2;

/** 取字段定义（defs 可能为空：老版本表单不输出定义表，此时按 label 找不到，交给调用方降级） */
function defsOf(raw) {
  return Array.isArray(raw && raw.defs) ? raw.defs : [];
}

/** 按 label 精确匹配（容忍首尾空白与全/半角冒号） */
function byLabel(defs, labels) {
  const want = new Set((labels || []).map(s => String(s).replace(/[:：]\s*$/, '').trim()));
  return defs.filter(d => want.has(String(d.label || '').replace(/[:：]\s*$/, '').trim()));
}

/** 字段值：flags（可见文本）优先，fields（input value）兜底 */
function val(raw, name) {
  if (!name) return '';
  const f = raw.fields || {};
  const g = raw.flags || {};
  const v = g[name] !== undefined && g[name] !== '' ? g[name] : (f[name] !== undefined ? f[name] : '');
  return v === null || v === undefined ? '' : String(v).trim();
}

/** new_address / address 型：取 .id / .name 两个子 input */
function addr(raw, name) {
  const f = raw.fields || {};
  const g = raw.flags || {};
  return {
    id: String(f[name + '.id'] || g[name + '.id'] || '').trim(),
    name: String(f[name + '.name'] || g[name + '.name'] || g[name] || '').trim(),
  };
}

/** 按 label 取单值字段的字段名（找不到返回 null） */
function fieldNameByLabel(raw, labels, cfg) {
  const defs = defsOf(raw);
  const hit = byLabel(defs, labels);
  if (hit.length) return hit[0].name;
  // 定义表缺失时的降级：配置里显式给了候选 id 才用（当前未配置，留扩展位）
  const fallback = (cfg && cfg.source && cfg.source.labelFallback) || {};
  const cand = (labels || []).map(l => fallback[String(l).replace(/[:：]\s*$/, '').trim()]).find(Boolean);
  return cand || null;
}

/** 行内字段：fields 优先，flags 兜底（金额类两处都有，取一致的任一处） */
function rowVal(raw, pre, name) {
  const f = raw.fields || {};
  const g = raw.flags || {};
  const k = pre + name;
  const v = f[k] !== undefined && f[k] !== '' ? f[k] : (g[k] !== undefined ? g[k] : '');
  return v === null || v === undefined ? '' : String(v).trim();
}

/** 科目编码 → 资金用途（最长前缀优先；未命中返回兜底并标记） */
function purposeOf(subjectCode, R) {
  const cfg = C(R);
  const code = String(subjectCode || '').trim();
  let best = null;
  for (const m of cfg.purposeBySubject || []) {
    if (code.startsWith(String(m.prefix))) {
      if (!best || String(m.prefix).length > String(best.prefix).length) best = m;
    }
  }
  if (best) return { purpose: best.purpose, matched: true, fallback: false };
  return { purpose: cfg.purposeFallback, matched: false, fallback: true };
}

/** 科目编码 → 科目名称（行内没有名称时的兜底；未命中返回空串） */
function subjectNameOf(subjectCode, R) {
  const cfg = C(R);
  const map = cfg.subjectNameByCode || {};
  const code = String(subjectCode || '').trim();
  if (map[code]) return map[code];
  // 逐级退到父级（长科目码按两位一截，直到命中映射）；两段起才有父级
  for (let i = code.length - SEG; i >= SEG * 2; i -= SEG) {
    const p = code.slice(0, i);
    if (map[p]) return map[p];
  }
  return '';
}

/** 明细行号：调用方已按明细表前缀取好就直接用，否则从 fields 的「表前缀.行号.字段」兜底推 */
function rowIndexesOf(raw) {
  if (Array.isArray(raw && raw.rowIndexes) && raw.rowIndexes.length) return raw.rowIndexes;
  return [...new Set(Object.keys((raw && raw.fields) || {}).map(k => (k.match(/^fd_[0-9a-f]+\.(\d+)\./) || [])[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
}

/** 两列口径金额相加（计划内 + 计划外）；两列都取不到返回 null */
function sumNullable(a, b) {
  if (a === null && b === null) return null;
  return (a === null ? 0 : a) + (b === null ? 0 : b);
}

/**
 * 解析资金计划单详情。
 * @returns {{docNo,planMonth,orgId,orgName,companyId,companyName,accountSet,rows:Array,blocked:Array}}
 */
function parsePlan(raw, R) {
  const cfg = C(R);
  const src = K.needObj(cfg, 'source', 'entrustPay');
  const L = K.needObj(src, 'labels', 'entrustPay.source');

  const docNoField = fieldNameByLabel(raw, L.docNo, cfg);
  const monthField = fieldNameByLabel(raw, L.planMonth, cfg);
  const orgField = fieldNameByLabel(raw, L.org, cfg);
  const orgCodeField = fieldNameByLabel(raw, L.orgCode, cfg);
  const companyField = fieldNameByLabel(raw, L.company, cfg);
  const accountSetField = fieldNameByLabel(raw, L.accountSet, cfg);

  const org = orgField ? addr(raw, orgField) : { id: '', name: '' };
  const company = companyField ? addr(raw, companyField) : { id: '', name: '' };
  // 账套名称：表单里常是未登记 label 的隐藏字段（如 fd_ztmc），取不到就用常量（示例建工账套固定）
  const KONST = (cfg.target && cfg.target.constants) || {};
  const accountSet = accountSetField ? val(raw, accountSetField) : (KONST.accountSet || '');

  const plan = {
    planFdId: String(raw.fdId || '').trim(),
    docNo: docNoField ? val(raw, docNoField) : '',
    planMonth: monthField ? val(raw, monthField) : '',
    orgId: org.id,
    orgName: org.name,
    orgCode: orgCodeField ? val(raw, orgCodeField) : '',
    companyId: company.id,
    companyName: company.name,
    accountSet,
    rows: [],
    blocked: [],
  };

  const RF = K.needObj(src, 'rowFields', 'entrustPay.source');
  const pre = (i) => `${src.detailTable}.${i}.`;
  const idxs = rowIndexesOf(raw);

  for (const i of idxs) {
    const p = pre(i);
    const subjectCode = rowVal(raw, p, RF.subjectCode);
    const subjectNameRaw = rowVal(raw, p, RF.subjectName);
    const payeeName = rowVal(raw, p, RF.payeeName);
    const approvedRaw = rowVal(raw, p, RF.approved);

    const row = {
      rowIndex: i,
      rowFdId: rowVal(raw, p, RF.rowFdId),
      subjectCode,
      subjectName: subjectNameRaw || subjectNameOf(subjectCode, R),
      payeeCode: rowVal(raw, p, RF.payeeCode),
      payeeName,
      teamCode: rowVal(raw, p, RF.teamCode),
      teamName: rowVal(raw, p, RF.teamName),
      settleCents: K.parseCents(rowVal(raw, p, RF.settle)),
      paidCents: K.parseCents(rowVal(raw, p, RF.paid)),
      debtCents: K.parseCents(rowVal(raw, p, RF.debt)),
      applyCents: K.parseCents(rowVal(raw, p, RF.apply)),
      approvedCents: K.parseCents(approvedRaw),
      note: rowVal(raw, p, RF.note),
      warnings: [],
      blocked: false,
      blockReasons: [],
    };

    if (!subjectNameRaw && row.subjectName) row.warnings.push('科目名称由配置兜底');
    if (!subjectNameRaw && !row.subjectName) row.warnings.push('科目名称缺失');
    if (row.approvedCents === null) row.warnings.push('批准数无法解析');
    if (row.settleCents !== null && row.paidCents !== null && row.debtCents !== null) {
      // 自洽校验：累计结算 − 累计付款 = 欠款额（容差 0）。不相等只告警，不阻断（历史单确有差额）。
      const d = row.settleCents - row.paidCents - row.debtCents;
      if (d !== 0) row.warnings.push(`欠款额不自洽（差 ${K.yuan2(d)}）`);
    }

    // 阻断项：缺科目 / 缺收款方 / 批准数非正
    const B = cfg.blocking || {};
    if (B.requireSubject && !row.subjectCode) { row.blocked = true; row.blockReasons.push('缺计划科目'); }
    if (B.requirePayee && !row.payeeName) { row.blocked = true; row.blockReasons.push('缺收款单位'); }
    if (B.requirePositiveApproved && !(row.approvedCents > 0)) { row.blocked = true; row.blockReasons.push('批准数非正'); }

    plan.rows.push(row);
  }

  // 单头缺失只告警（历史单据偶有字段空），不阻断整单
  if (!plan.planMonth) plan.warnings = (plan.warnings || []).concat('计划年月缺失');
  if (!plan.orgId) plan.warnings = (plan.warnings || []).concat('财务组织缺失');
  return plan;
}

/**
 * 解析资金计划调整申请单（XMZJFPJHTZ，2026-12-21 接入）。
 * 与资金计划申请（XMBZJJHSQ）是两套表单：明细表前缀不同、列含义不同。
 *   - 一行 = 某月 / 科目 / 收款方 / 班组的追加批准额度：
 *       批准数 = 计划内批准数 + 计划外批准数（= 表单「本次批准金额小计」）
 *       申请数 = 计划内申请数 + 计划外申请数
 *   - 累计结算 / 累计付款 / 欠款额是客商累计数（与计划单同名列同义），照录供展示与委托付款表单参考；
 *     驾驶舱汇总时不得与计划单重复相加（见 metrics.js）。
 *   - 计划内调整 / 计划外调整非 0 时只告警：批准数按批准列取值，不自行加减。
 * 返回结构与 parsePlan 一致，可直接落 v3_entrust_plan_row 并参与待选、发起委托付款。
 */
function parseAdjust(raw, R) {
  const cfg = C(R);
  const A = K.needObj(cfg, 'adjust', 'entrustPay');
  const L = K.needObj(A, 'labels', 'entrustPay.adjust');
  const RF = K.needObj(A, 'rowFields', 'entrustPay.adjust');

  const docNoField = fieldNameByLabel(raw, L.docNo, cfg);
  const monthField = fieldNameByLabel(raw, L.planMonth, cfg);
  const orgField = fieldNameByLabel(raw, L.org, cfg);
  const orgCodeField = fieldNameByLabel(raw, L.orgCode, cfg);
  const companyField = fieldNameByLabel(raw, L.company, cfg);
  const accountSetField = fieldNameByLabel(raw, L.accountSet, cfg);

  const org = orgField ? addr(raw, orgField) : { id: '', name: '' };
  const company = companyField ? addr(raw, companyField) : { id: '', name: '' };
  const KONST = (cfg.target && cfg.target.constants) || {};
  const accountSet = accountSetField ? val(raw, accountSetField) : (KONST.accountSet || '');

  const plan = {
    planFdId: String(raw.fdId || '').trim(),
    docNo: docNoField ? val(raw, docNoField) : '',
    planMonth: monthField ? val(raw, monthField) : '',
    orgId: org.id,
    orgName: org.name,
    orgCode: orgCodeField ? val(raw, orgCodeField) : '',
    companyId: company.id,
    companyName: company.name,
    accountSet,
    isAdjust: true,
    rows: [],
    blocked: [],
    warnings: [],
  };

  const pre = (i) => `${A.detailTable}.${i}.`;
  const idxs = rowIndexesOf(raw);
  const B = cfg.blocking || {};

  for (const i of idxs) {
    const p = pre(i);
    const n = (key) => K.parseCents(rowVal(raw, p, key));
    const subjectCode = rowVal(raw, p, RF.subjectCode);
    const subjectNameRaw = rowVal(raw, p, RF.subjectName);
    const payeeName = rowVal(raw, p, RF.payeeName);
    const approvedIn = n(RF.approvedIn);
    const approvedOut = n(RF.approvedOut);
    const adjustIn = n(RF.adjustIn);
    const adjustOut = n(RF.adjustOut);

    const row = {
      rowIndex: i,
      rowFdId: rowVal(raw, p, RF.rowFdId),
      subjectCode,
      subjectName: subjectNameRaw || subjectNameOf(subjectCode, R),
      payeeCode: rowVal(raw, p, RF.payeeCode),
      payeeName,
      teamCode: rowVal(raw, p, RF.teamCode),
      teamName: rowVal(raw, p, RF.teamName),
      settleCents: n(RF.settle),
      paidCents: n(RF.paid),
      debtCents: n(RF.debt),
      applyCents: sumNullable(n(RF.applyIn), n(RF.applyOut)),
      approvedInCents: approvedIn,
      approvedOutCents: approvedOut,
      approvedCents: sumNullable(approvedIn, approvedOut),
      note: rowVal(raw, p, RF.note),
      warnings: [],
      blocked: false,
      blockReasons: [],
    };

    if (!subjectNameRaw && row.subjectName) row.warnings.push('科目名称由配置兜底');
    if (!subjectNameRaw && !row.subjectName) row.warnings.push('科目名称缺失');
    if (row.approvedCents === null) row.warnings.push('批准数无法解析');
    if ((adjustIn || 0) !== 0 || (adjustOut || 0) !== 0) {
      row.warnings.push(`含调整数（计划内 ${K.yuan2(adjustIn || 0)} / 计划外 ${K.yuan2(adjustOut || 0)}），批准数按批准列取值`);
    }
    if (row.settleCents !== null && row.paidCents !== null && row.debtCents !== null) {
      const d = row.settleCents - row.paidCents - row.debtCents;
      if (d !== 0) row.warnings.push(`欠款额不自洽（差 ${K.yuan2(d)}）`);
    }

    if (B.requireSubject && !row.subjectCode) { row.blocked = true; row.blockReasons.push('缺计划科目'); }
    if (B.requirePayee && !row.payeeName) { row.blocked = true; row.blockReasons.push('缺收款单位'); }
    if (B.requirePositiveApproved && !(row.approvedCents > 0)) { row.blocked = true; row.blockReasons.push('批准数非正'); }

    plan.rows.push(row);
  }

  if (!plan.planMonth) plan.warnings.push('计划年月缺失');
  if (!plan.orgId) plan.warnings.push('财务组织缺失');
  return plan;
}

/** 人民币大写（整数分）。页面 chinaValue 组件算不出时的兜底 */
function upperOf(cents) {
  const v = Math.abs(K.cents(cents, '金额'));
  if (v === 0) return '零元整';
  const D = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
  const U = ['', '拾', '佰', '仟'];
  const G = ['', '万', '亿', '兆'];
  const yuan = Math.floor(v / 100);
  const jiao = Math.floor((v % 100) / 10);
  const fen = v % 10;

  // 整数部分：按 4 位分组，从高到低拼；组内 0 只在两个非零数字之间补一个「零」
  const GROUP = 1e4; // 人民币大写按四位一组（万进制）
  const groups = [];
  for (let n = yuan; n > 0; n = Math.floor(n / GROUP)) groups.push(n % GROUP);
  let s = '';
  for (let gi = groups.length - 1; gi >= 0; gi--) {
    const g = groups[gi];
    if (g === 0) { if (s && !s.endsWith('零')) s += '零'; continue; }
    const digits = String(g).padStart(SEG * 2, '0').split('').map(Number);
    if (s && digits[0] === 0 && !s.endsWith('零')) s += '零'; // 低组不足 4 位 → 组间补零
    let t = '';
    let zero = false;
    for (let i = 0; i < SEG * 2; i++) {
      const d = digits[i];
      const unit = 3 - i;
      if (d === 0) { if (t) zero = true; continue; }
      if (zero) { t += '零'; zero = false; }
      t += D[d] + U[unit];
    }
    s += t + G[gi];
  }
  s = s.replace(/零+$/, '');

  let out = s ? s + '元' : '';
  if (jiao === 0 && fen === 0) out += '整';
  else {
    if (jiao > 0) out += D[jiao] + '角';
    else if (s) out += '零';
    if (fen > 0) out += D[fen] + '分';
  }
  return out;
}

/**
 * 构造 fill.js 的输入（一张委托付款申请 = 一条 payload）。
 * @param plan parsePlan 结果
 * @param row  其中一行
 * @param opts { amountCents?, summary?, purpose?, applyDate, now? }
 */
function buildPayload(plan, row, opts, R) {
  const cfg = C(R);
  const T = K.needObj(cfg, 'target', 'entrustPay');
  const KONST = K.needObj(T, 'constants', 'entrustPay.target');
  const o = opts || {};

  if (!plan || !row) throw new K.RuleInputError('buildPayload 需要 plan 与 row');
  if (row.blocked) throw new K.RuleInputError(`资金计划行被阻断：${(row.blockReasons || []).join('、')}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(o.applyDate || ''))) throw new K.RuleInputError(`申请日期应为 YYYY-MM-DD：${o.applyDate}`);

  const approved = K.cents(row.approvedCents, '批准数');
  const amount = o.amountCents === undefined || o.amountCents === null ? approved : K.cents(o.amountCents, '申请金额');
  if (!(amount > 0)) throw new K.RuleInputError(`申请金额必须为正：${amount}`);

  const warnings = [...(row.warnings || [])];
  if (amount > approved) warnings.push(`申请金额 ${K.yuan2(amount)} 超过批准数 ${K.yuan2(approved)}`);

  const p = o.purpose ? { purpose: o.purpose, matched: true } : purposeOf(row.subjectCode, R);
  if (p.fallback) warnings.push(`科目 ${row.subjectCode} 未在用途映射内，按兜底「${p.purpose}」`);

  const summary = o.summary || K.fmt(K.needStr(cfg, 'summaryTpl', 'entrustPay'), { payee: row.payeeName, purpose: p.purpose });

  return {
    key: `${plan.planFdId}#${row.rowIndex}`,
    planFdId: plan.planFdId,
    planDocNo: plan.docNo,
    rowIndex: row.rowIndex,
    rowFdId: row.rowFdId,
    planMonth: plan.planMonth,
    applyDate: o.applyDate,
    accountSet: plan.accountSet || KONST.accountSet,
    companyId: plan.companyId || KONST.companyId,
    companyName: plan.companyName || KONST.companyName,
    applyUnitFlag: KONST.applyUnitFlag,
    orgId: plan.orgId,
    orgName: plan.orgName,
    orgCode: plan.orgCode || '',
    subjectCode: row.subjectCode,
    subjectName: row.subjectName,
    purpose: p.purpose,
    payeeCode: row.payeeCode,
    payeeName: row.payeeName,
    teamName: row.teamName,
    settle: K.yuan2(row.settleCents === null ? 0 : row.settleCents),
    paid: K.yuan2(row.paidCents === null ? 0 : row.paidCents),
    balance: K.yuan2(approved),
    amount: K.yuan2(amount),
    amountCents: amount,
    amountUpper: upperOf(amount),
    summary,
    currency: KONST.currency,
    rate: KONST.rate,
    payModeValue: KONST.payModeValue,
    payModeLabel: KONST.payModeLabel,
    bankAccount: '',
    bankName: '',
    warnings,
  };
}

/**
 * 解析历史委托付款单详情（含人工发起的单），用于：
 *   ①「已发起」额度自动扣减（解决重复发起风险）
 *   ②客商开户行/账号反查（OA 客商档案没开放接口，用历史单上的真实值兜底）
 *
 * 委托付款单与资金计划单不是同一张表单，但字段 id 与 target.fields 一致，
 * 所以复用 target.fields，只按 label 取单号。
 * @returns {{payFdId,docNo,docStatus,planMonth,subjectCode,subjectName,payeeCode,payeeName,amountCents,bankAccount,bankName,applyDate}}
 */
function parsePayDoc(raw, R) {
  const cfg = C(R);
  const F = K.needObj(K.needObj(cfg, 'target', 'entrustPay'), 'fields', 'entrustPay.target');
  const L = K.needObj(K.needObj(cfg, 'source', 'entrustPay'), 'labels', 'entrustPay.source');
  const H = K.needObj(cfg, 'histPay', 'entrustPay');

  const docNoField = fieldNameByLabel(raw, L.docNo, cfg);
  const amountField = F[H.amountField] ? H.amountField : H.amountFallbackField;
  const subjectCode = val(raw, F.subjectCode);
  const amountCents = K.parseCents(val(raw, F[amountField])) === null
    ? K.parseCents(val(raw, F[H.amountFallbackField]))
    : K.parseCents(val(raw, F[amountField]));

  return {
    payFdId: String(raw.fdId || '').trim(),
    docNo: docNoField ? val(raw, docNoField) : '',
    docStatus: String(raw.docStatus || '').trim(),
    planMonth: val(raw, F.planMonth) || val(raw, F.planMonthHidden),
    subjectCode,
    subjectName: subjectNameOf(subjectCode, R),
    payeeCode: val(raw, F.payeeCode),
    payeeName: val(raw, F.payeeName),
    amountCents: amountCents === null ? 0 : amountCents,
    bankAccount: val(raw, F.bankAccount),
    bankName: val(raw, F.bankName),
    applyDate: val(raw, F.applyDate),
  };
}

/** 历史付款单是否计入「已发起」（撤回/作废/否决这类不算占用额度） */
function countPayStatus(status, R) {
  const H = K.needObj(C(R), 'histPay', 'entrustPay');
  const s = String(status || '');
  if (!s) return true; // 状态抓不到时按占用处理（宁可少发，不可多发）
  if ((H.excludeStatuses || []).some(x => s.includes(x))) return false;
  if (!(H.countStatuses || []).length) return true;
  return H.countStatuses.some(x => s.includes(x));
}

/** 额度匹配键：计划年月 + 计划科目 + 收款单位名称（名称是两边都必有的字段，编码偶有空值） */
function usageKey(month, subjectCode, payeeName) {
  const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, '');
  return `${norm(month)}|${norm(subjectCode)}|${norm(payeeName)}`;
}

/**
 * 「已发起」额度分配（纯函数）。
 * 同一 (计划年月, 科目, 收款单位) 可能对应多张计划单的多个明细行，
 * 历史付款单本身不带计划行号，所以按 (计划年月, 计划单号, 行号) 顺序把金额依次扣减，
 * 扣不完的部分进 unmatched，前端显式提示人工核对（不静默丢弃）。
 *
 * @param rows   计划明细行 [{planFdId,planMonth,subjectCode,payeeName,rowIndex,approvedCents}]
 * @param drafts 本工作台草稿 [{plan_fd_id,row_index,amount_cents}]
 * @param hist   历史付款单 [{plan_month,subject_code,payee_name,amount_cents,doc_no,doc_status}]
 * @returns {{rows:Array, unmatched:Array}}
 */
function allocateUsage(rows, drafts, hist, R) {
  const draftMap = new Map();
  for (const d of drafts || []) {
    const k = `${d.plan_fd_id}#${d.row_index}`;
    draftMap.set(k, (draftMap.get(k) || 0) + Number(d.amount_cents || 0));
  }
  // 历史单按匹配键分桶
  const buckets = new Map();
  for (const h of hist || []) {
    if (R && !countPayStatus(h.doc_status, R)) continue;
    const k = usageKey(h.plan_month, h.subject_code, h.payee_name);
    if (!buckets.has(k)) buckets.set(k, { rest: 0, docs: [] });
    const b = buckets.get(k);
    b.rest += Number(h.amount_cents || 0);
    if (h.doc_no) b.docs.push(h.doc_no);
  }

  const sorted = [...(rows || [])].sort((a, b) => String(a.planMonth || '').localeCompare(String(b.planMonth || ''))
    || String(a.planFdId || '').localeCompare(String(b.planFdId || '')) || (a.rowIndex - b.rowIndex));

  const out = [];
  for (const r of sorted) {
    const draftedCents = draftMap.get(`${r.planFdId}#${r.rowIndex}`) || 0;
    const approved = Number(r.approvedCents || 0);
    const capacity = Math.max(0, approved - draftedCents);
    const b = buckets.get(usageKey(r.planMonth, r.subjectCode, r.payeeName));
    let histCents = 0;
    if (b && b.rest > 0 && capacity > 0) {
      histCents = Math.min(b.rest, capacity);
      b.rest -= histCents;
    }
    const usedCents = draftedCents + histCents;
    out.push({
      ...r,
      draftedCents,
      histCents,
      usedCents,
      availableCents: Math.max(0, approved - usedCents),
      histDocs: b ? b.docs.slice(0, 5) : [],
    });
  }

  const unmatched = [...buckets.entries()]
    .filter(([, b]) => b.rest > 0)
    .map(([k, b]) => ({ key: k, restCents: b.rest, docs: b.docs.slice(0, 5) }));
  return { rows: out, unmatched };
}

/**
 * 客商银行信息索引（纯函数）：取该客商最近一张有开户行/账号的历史单。
 * 同一编码多张单时按 apply_date、单号倒序取最新。
 */
function bankIndex(hist) {
  const byCode = {};
  const byName = {};
  const list = [...(hist || [])]
    .filter(h => h.bank_account || h.bank_name)
    .sort((a, b) => String(b.apply_date || '').localeCompare(String(a.apply_date || ''))
      || String(b.doc_no || '').localeCompare(String(a.doc_no || '')));
  for (const h of list) {
    const v = { bankAccount: h.bank_account || '', bankName: h.bank_name || '', sourceDocNo: h.doc_no || '', sourceAt: h.apply_date || '' };
    if (h.payee_code && !byCode[h.payee_code]) byCode[h.payee_code] = v;
    if (h.payee_name && !byName[h.payee_name]) byName[h.payee_name] = v;
  }
  return { byCode, byName };
}

module.exports = {
  parsePlan, parseAdjust, buildPayload, purposeOf, subjectNameOf, upperOf, fieldNameByLabel, addr, val,
  parsePayDoc, countPayStatus, usageKey, allocateUsage, bankIndex,
};

