'use strict';

// 成本抓取和明细抓取分别保留各自的范围与顺序。这里不参与正式发票匹配。
function projectTargets(registry, rules) {
  const books = new Map(registry.books.map(b => [b.key, b]));
  const costs = [];
  const invoiceNames = {};
  for (const entry of rules.yishuiProjects.books) {
    const b = books.get(entry.key);
    if (!b.inScope) continue;
    const { proId, proName } = b.yishui;
    const base = { book: b.key, label: entry.label || b.label };
    invoiceNames[b.key] = [proName];
    for (const extra of entry.extraCosts || []) {
      costs.push({ ...base, proId: extra.proId, note: extra.name });
      if (extra.invoiceDetail) invoiceNames[b.key].push(extra.name);
    }
    costs.push({ ...base, proId: Number(proId), note: proName + (entry.mainNote || '') });
  }
  return { costs, invoiceNames };
}

module.exports = { projectTargets };
