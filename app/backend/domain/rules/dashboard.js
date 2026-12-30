'use strict';

const num = v => Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0;
const amount = {
  debit: r => num(r.debit_cents),
  credit: r => num(r.credit_cents),
  netDebit: r => num(r.debit_cents) - num(r.credit_cents),
  netCredit: r => num(r.credit_cents) - num(r.debit_cents),
};

// 在整个选定期间内判定父子层级。排序后只需检查紧邻的下一个编码。
function leavesOf(rows) {
  const codes = [...new Set(rows.map(r => String(r.subject_code)))].sort();
  const parents = new Set(codes.filter((code, i) => codes[i + 1]?.startsWith(code)));
  return rows.filter(r => !parents.has(String(r.subject_code)));
}

/** 先确定每项指标的明细及方向，再以同一组明细计算卡片合计。 */
function balances(rows, R) {
  const leaves = leavesOf(rows);
  const out = {};
  for (const [key, rule] of Object.entries(R.dashboard.accounts)) {
    const items = [];
    let totalCents = 0;
    for (const row of leaves) {
      if (!rule.prefixes.some(prefix => String(row.subject_code).startsWith(prefix))) continue;
      const valueCents = amount[rule.direction](row);
      items.push({ row, valueCents });
      totalCents += valueCents;
    }
    out[key] = { items, totalCents };
  }
  return out;
}

module.exports = { balances, leavesOf };
