'use strict';
/**
 * 3.0 原生费用类型映射（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/yishuiCostMap.js。
 * 费用类型树读本地镜像 v3_yishui_cost_subject，选节点走 P2 costType.pick；
 * 节点 code → 易税 accountDetailCostId 查 v3_yishui_cost_id（权威口径），名称反查兜底。
 */
const N = require('../../../domain/rules');
const { rt, cached } = require('../_runtime');

function nodes() {
  return cached('costMap.nodes', () => rt().repo.all(`SELECT code, name, level, parent_code FROM v3_yishui_cost_subject
    WHERE parent_code IS NOT NULL AND parent_code <> ''`).map(n => ({ code: String(n.code), name: n.name })));
}
function idByName() {
  return cached('costMap.idByName', () => {
    const m = new Map();
    for (const r of rt().repo.all(`SELECT DISTINCT cost_type, cost_type_name FROM v3_yishui_invoice_line
      WHERE IFNULL(cost_type,'') <> '' AND IFNULL(cost_type_name,'') <> ''`)) {
      const k = String(r.cost_type_name).trim();
      if (!m.has(k)) m.set(k, new Set());
      m.get(k).add(String(r.cost_type));
    }
    return m;
  });
}
/** 节点 code → 易税 accountDetailCostId（权威口径，来自 costtree 镜像 v3_yishui_cost_id） */
function idByCode() {
  return cached('costMap.idByCode', () => {
    const m = new Map();
    let rows = [];
    try {
      rows = rt().repo.all('SELECT code, cost_id FROM v3_yishui_cost_id');
    } catch (e) { rows = []; }
    for (const r of rows) m.set(String(r.code), String(r.cost_id));
    return m;
  });
}

async function tree() { return nodes(); }

function pick(rows, subjectCode) {
  const r = N.costType.pick(String(subjectCode || ''), rows || nodes(), rt().R);
  if (r.status !== 'matched') return null;
  const byCode = idByCode().get(String(r.node.code));
  if (byCode) return { costType: byCode, name: r.node.name, code: r.node.code, via: 'costtree' };
  const ids = idByName().get(String(r.node.name).trim());
  return { costType: ids && ids.size === 1 ? [...ids][0] : null, name: r.node.name, code: r.node.code, via: 'local' };
}

async function forSubject(subjectCode) { return pick(nodes(), subjectCode); }

module.exports = { tree, pick, forSubject, clear: () => true };
