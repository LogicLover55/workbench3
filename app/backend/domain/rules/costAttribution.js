'use strict';
/**
 * 成本归属判定（3.0，纯函数）——对应 2.1 rules/costAttribution.js
 * 口径：config/rules/cost-attribution.json（R.costAttribution）。判不了就返回 scope=null，调用方须人工确认，不得默认归入。
 */
const { need, needArr, needObj, re, str, startsAny } = require('./_kit');

const RULE_VERSION = 'cost-attr-v3';
const W = 'cost-attribution.json';

function judge(doc, R) {
  const order = needArr(R, 'costAttribution.order', W);
  const ev = needObj(R, 'costAttribution.evidence', W);
  const fields = [['costDept', str(doc && doc.costDept)], ['applyUnit', str(doc && doc.applyUnit)]];
  for (const [k, v] of fields) {
    if (!v) continue;
    for (const o of order) if (re(o.pattern).test(v)) return { scope: o.scope, reason: o.reason, evidence: `${ev[k]}：${v}` };
  }
  const e = fields.filter(([, v]) => v).map(([k, v]) => `${ev[k]}：${v}`).join('；');
  return { scope: null, reason: 'ambiguous', evidence: e || need(R, 'costAttribution.emptyEvidence', W) };
}

function applies(doc, R) {
  const a = needObj(R, 'costAttribution.applies', W);
  return startsAny(str(doc && doc.docNo), a.docNoPrefixes) || startsAny(str(doc && doc.title), a.titlePrefixes);
}

module.exports = { RULE_VERSION, judge, applies };
