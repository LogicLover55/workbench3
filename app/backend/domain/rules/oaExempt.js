'use strict';
/**
 * B2 免流程规则匹配（2026-12-21）——纯函数，无 IO。
 *
 * 规则形如：{ id, label, enabled, note, when: { summary_any:[...], subject_prefix_any:[...] } }
 * 判定（保守）：
 *   ① 规则必须 enabled，且 when 至少给了一个条件；
 *   ② summary_any 非空 → 凭证摘要必须包含其中至少一个关键词（子串匹配）；
 *   ③ subject_prefix_any 非空 → 凭证任一分录科目代码必须以其中至少一个前缀开头；
 *   ④ 全部条件同时满足才算命中；拿不准的凭证（没列规则）不命中，留给人工逐张判断。
 */

function normText(s) { return String(s == null ? '' : s); }

/** 单条规则是否命中一张凭证（v = { summary, subjectCodes:[...] }） */
function matchRule(rule, v) {
  if (!rule || rule.enabled === false) return false;
  const w = rule.when || {};
  const summaryAny = (w.summary_any || []).map(normText).filter(Boolean);
  const prefixAny = (w.subject_prefix_any || []).map(normText).filter(Boolean);
  if (!summaryAny.length && !prefixAny.length) return false;
  const sum = normText(v && v.summary);
  if (summaryAny.length && !summaryAny.some(k => sum.includes(k))) return false;
  if (prefixAny.length) {
    const codes = (v && Array.isArray(v.subjectCodes) ? v.subjectCodes : []).map(String);
    if (!codes.some(c => prefixAny.some(p => c.startsWith(p)))) return false;
  }
  return true;
}

/** 按规则表顺序找第一条命中的规则；没有返回 null */
function suggest(v, rules) {
  for (const r of rules || []) {
    if (matchRule(r, v)) return { id: r.id, label: r.label || r.id, note: r.note || null };
  }
  return null;
}

module.exports = { matchRule, suggest };
