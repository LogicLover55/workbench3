'use strict';
/**
 * 易税费用类型选择（3.0 新增纯函数，F-134）
 *   单向前缀：凭证科目码以节点 code 开头才算候选；取最长；最长有并列 → 转人工。
 * 口径：config/rules/cost-type.json（R.costType）
 */
const { need, str } = require('./_kit');

const VERSION = 'cost-type-v3';
const W = 'cost-type.json';

/**
 * @param {string} subjectCode 凭证科目码
 * @param {Array<{code:string,name?:string,id?:any}>} nodes 易税费用类型节点
 */
function pick(subjectCode, nodes, R) {
  if (need(R, 'costType.direction', W) !== 'subjectStartsWithNode') throw new Error('cost-type.json#direction 只支持 subjectStartsWithNode');
  if (need(R, 'costType.pick', W) !== 'longest') throw new Error('cost-type.json#pick 只支持 longest');
  const ambiguous = need(R, 'costType.ambiguous', W);
  const c = str(subjectCode);
  if (!c) return { status: 'none', node: null, candidates: [] };
  const cands = (nodes || []).filter(n => str(n.code) && c.startsWith(str(n.code)));
  if (!cands.length) {
    // 别名兜底（恢复 2.1 yishuiCostMap#ALIAS）：如原材料→材料费。
    // 只在前缀直接匹配不到时生效，取最长别名前缀，命中唯一节点；具体别名见配置文件。
    const alias = (R && R.costType && R.costType.alias) || {};
    const hit = Object.keys(alias).filter(k => k && c.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (hit) {
      const node = (nodes || []).find(n => str(n.code) === str(alias[hit]));
      if (node) return { status: 'matched', node, candidates: [node], viaAlias: hit };
    }
    return { status: 'none', node: null, candidates: [] };
  }
  const max = Math.max(...cands.map(n => str(n.code).length));
  const top = cands.filter(n => str(n.code).length === max);
  if (top.length > 1) return { status: ambiguous, node: null, candidates: top };
  return { status: 'matched', node: top[0], candidates: cands };
}

module.exports = { VERSION, pick };
