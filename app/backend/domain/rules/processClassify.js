'use strict';
/**
 * 流程分类（3.0，纯函数）——对应 2.1 rules/processClassify.js（v1 原样保留的唯一规则，行为逐字一致）
 * 口径：config/rules/process-classify.json（R.processClassify）；组织名判定共用 R.loan.orgSuffixKeywords。
 */
const { need, needArr, needObj, re, str } = require('./_kit');

const VERSION = 'process-v3.0';
const W = 'process-classify.json';
const HAN = /[\u4e00-\u9fa5]/;
const PK_SHAPE = /^[0-9a-f]{32}$/i;

const hit = (pattern, text, flags) => !!pattern && re(pattern, flags).test(text);
/** 规则命中：title 或 docNo 任一命中（docNo 忽略大小写，与 2.1 一致） */
function ruleHit(rule, t, no) {
  return hit(rule.title, t) || hit(rule.docNo, no, 'i');
}

function catName(key, R) {
  const c = needArr(R, 'processClassify.cats', W).find(x => x.key === key);
  return c ? c.name : key;
}

function isExcluded(title, docNo, R) {
  const ex = needObj(R, 'processClassify.exclude', W);
  return hit(ex.titlePattern, str(title)) || hit(ex.docNoPattern, str(docNo), 'i');
}

/** 标题/单号 → 类目 key；剔除返回 null */
function classify(title, docNo, R) {
  const t = str(title);
  const no = str(docNo);
  if (isExcluded(t, no, R)) return null;
  for (const rule of needArr(R, 'processClassify.rules', W)) {
    if (!ruleHit(rule, t, no)) continue;
    for (const r of rule.refine || []) if (ruleHit(r, t, no)) return r.result;
    return rule.result;
  }
  return need(R, 'processClassify.defaultResult', W);
}

/** 往来公司名：先抓公司全名，再按标题分段兜底 */
function counterparty(title, R) {
  const c = needObj(R, 'processClassify.counterparty', W);
  const t = str(title);
  const m = t.match(re(c.fullPattern));
  if (m) {
    let nm = m[1].replace(re(c.edgeTrimPattern, 'g'), '');
    while (re(c.leadTrimPattern).test(nm) && nm.length > c.leadTrimMinLen) nm = nm.slice(1);
    if (!re(c.ownEntityPattern).test(nm)) return nm;
  }
  for (const s of t.split(re(c.segmentSplitPattern)).map(x => x.trim()).filter(Boolean)) {
    if (!re(c.segmentPattern).test(s)) continue;
    if (re(c.segmentRejectPattern).test(s)) continue;
    if (s.length > c.segmentMaxLen) continue;
    return s;
  }
  return null;
}

/**
 * 往来公司名（字段优先版，counterparty 的超集；counterparty 本身行为不变）
 * 2026-12-08：修「标题正则 {2,10} 上限把长公司名切掉首字」+「subcontract/review 不用 OA 字段」两个缺陷。
 *   1) OA 表单字段（nameFieldKeys：party_b/builder/supplier）有真名 → 直接用（申报人填的，最可信）
 *   2) 关联发票销方（易税同步来，字段填「未确定」时靠它兜底）
 *   3) 标题抽到名，但左侧紧邻仍是汉字（说明被长度上限截断）→ 用 anchorPattern 以分隔符为左边界重取
 *   4) 标题抽不到 → anchorPattern 兜底
 *   5) 全落空 → null（调用方自行回落 emptyText）
 */
function counterpartyOf(doc, fields, R, invoiceSeller, billingBuyer) {
  const c = needObj(R, 'processClassify.counterparty', W);
  const f = fields || {};
  const unknown = c.unknownValuePattern ? re(c.unknownValuePattern) : null;
  const usable = v => { const s = str(v).trim(); return s && !(unknown && unknown.test(s)) ? s : null; };
  // 2026-12-14：付款单的对方单位就是收款方，OA 字段名「收款方单位名称」→ payee_company。
  // 它不在 nameFieldKeys（party_b/builder/supplier）里，标题兜底又不认「批发部」这类后缀，
  // 于是委托付款单（PTWTFKSQ 类）「对方单位」列空白。仅 payment 生效，其余类型行为不变。
  const TP = needObj(R, 'processClassify.types', W);
  if (str(doc && doc.processType) === TP.payment) {
    const payee = usable(f.payee_company);
    if (payee) return payee;
  }
  // 2026-12-25：开票申请表 OA 表单没有对方单位字段，购买方（合同甲方）由易税开票申请的 buyer_name 带出
  //   （唯一来源 v3_yishui_billing，调用方按 oa_id 或表单 yishui_billing_id/yishui_ref 取好传入）。
  if ((c.billingBuyerTypes || []).map(String).includes(str(doc && doc.processType))) {
    const buyer = usable(billingBuyer);
    if (buyer) return buyer;
  }
  for (const k of (c.nameFieldKeys || [])) {
    const v = usable(f[k]);
    if (v) return v;
  }
  const seller = usable(invoiceSeller);
  if (seller) return seller;
  const t = str(doc && doc.title);
  const nm = counterparty(t, R);
  if (nm) {
    const i = t.indexOf(nm);
    // 左邻汉字 = 匹配起点被长度上限右移，首字被吃掉了
    if (i > 0 && HAN.test(t.charAt(i - 1))) {
      const m = c.anchorPattern ? t.match(re(c.anchorPattern)) : null;
      if (m) return m[1];
    }
    return nm;
  }
  const m = c.anchorPattern ? t.match(re(c.anchorPattern)) : null;
  if (m) return m[1];
  // 2026-12-08：无任何可用来源时回落 OA 字段原值（多为「未确定」）。
  // 辅材/物资零星采购评审这类单据，签合同时供应商本就未定，显示「未确定」比留空白更有信息量。
  for (const k of (c.nameFieldKeys || [])) {
    const s = str(f[k]).trim();
    if (s && !PK_SHAPE.test(s)) return s;   // 32 位十六进制是档案 PK，不能当名字展示
  }
  // 字段整行没抓到（3.0 有 22% 的 oa_document 行零字段）时，标题里往往明写「未确定/未确认」，
  // 直接透出该词，列表才不会误显示为空白（让人以为程序漏抓）。
  const um = unknown ? t.match(unknown) : null;
  if (um) return um[0];
  return null;
}

/** 报销类型 */
function reportType(title, docNo, R) {
  const t = str(title);
  const no = str(docNo);
  for (const r of needArr(R, 'processClassify.reportTypes', W)) if (ruleHit(r, t, no)) return r.label;
  return need(R, 'processClassify.reportTypeDefault', W);
}

/** 名称像不像组织（loan.json 的 orgSuffixKeywords；knownPersons 永远按个人） */
function isOrgName(name, R) {
  const t = str(name);
  if (!t) return false;
  if (needArr(R, 'loan.knownPersons', 'loan.json').includes(t)) return false;
  return needArr(R, 'loan.orgSuffixKeywords', 'loan.json').some(k => k && t.endsWith(k));
}

function isFundPlan(processType, docNo, R) {
  const T = needObj(R, 'processClassify.types', W);
  return str(processType) === T.payment && hit(need(R, 'processClassify.plate.paymentPlanDocNoPattern', W), str(docNo), 'i');
}

/** 列表板块列 */
function plateOf(d, selected, extra, R) {
  const P = needObj(R, 'processClassify.plate', W);
  const T = needObj(R, 'processClassify.types', W);
  const pt = str(d.processType);
  const f = (extra && extra.fields) || {};
  const none = { hidden: true, text: '', kind: 'none' };
  if (P.hiddenTypes.includes(pt)) return none;
  if (!selected) return { hidden: false, text: catName(pt, R), kind: 'category' };
  if (P.hiddenWhenSelected.includes(pt)) return none;
  const cp = () => counterparty(d.title, R) || P.emptyText;
  if (pt === T.report) return { hidden: false, text: reportType(d.title, d.docNo, R), kind: 'reportType' };
  if (pt === T.settle) {
    const sup = str(f.supplier);
    if (sup && !re(P.unknownPattern).test(sup)) return { hidden: false, text: sup, kind: 'company' };
    const inv = str(extra && extra.invoiceSeller);
    if (inv) return { hidden: false, text: inv, kind: 'company' };
    return { hidden: false, text: cp(), kind: 'company' };
  }
  if (pt === T.payment) {
    if (isFundPlan(pt, d.docNo, R)) return none;
    const payee = str(f.payee_company);
    if (payee) return { hidden: false, text: payee, kind: 'company' };
    return { hidden: false, text: cp(), kind: 'company' };
  }
  if (pt === T.subcontract || pt === T.review) return { hidden: false, text: counterpartyOf(d, f, R, extra && extra.invoiceSeller) || P.emptyText, kind: 'company' };
  if (pt === T.loan) {
    const person = str(f.payee_person);
    const company = str(f.payee_company);
    if (company && isOrgName(company, R)) return { hidden: false, text: company, kind: 'company' };
    if (person) return { hidden: false, text: person, kind: 'person' };
    if (company) return { hidden: false, text: company, kind: 'person' };
    return { hidden: false, text: d.applicant || P.emptyText, kind: 'person' };
  }
  if (pt === T.transfer) {
    const m = str(f.transfer_month);
    const c = str(f.transfer_content);
    if (c) return { hidden: false, text: (m ? m + P.transferMonthSuffix : '') + c, kind: 'content' };
  }
  return { hidden: false, text: catName(pt, R), kind: 'category' };
}

function displayOf(processType, docNo, R) {
  const D = needObj(R, 'processClassify.display', W);
  const pt = str(processType);
  const plan = D.fundPlanHides && isFundPlan(pt, docNo, R);
  return { hideAmount: D.hideAmountTypes.includes(pt) || plan, hideBook: D.hideBookTypes.includes(pt) || plan };
}

module.exports = { VERSION, classify, isExcluded, reportType, counterparty, counterpartyOf, plateOf, displayOf, isFundPlan, isOrgName, catName };
