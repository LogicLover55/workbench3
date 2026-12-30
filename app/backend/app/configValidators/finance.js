'use strict';
// 配置校验 · 结算与聚合：零容差、闭环比对（D1）、现金流（F-234）、异常注册表自洽
const { req, same } = require('./_util');

/** 零容差（F-336）+ D1 闭环比对口径 */
function p2Tolerance(c) {
  const r = c.rules;
  const t = c.templates;
  req(r.closure.toleranceCents === 0, '零容差：closure.json#toleranceCents 必须为 0');
  req(r.compare.toleranceCents === 0, '零容差：compare.json#toleranceCents 必须为 0');
  req(r.matching.thresholds && r.matching.thresholds.amountToleranceCents === 0, '零容差：matching.json#thresholds.amountToleranceCents 必须为 0');
  // D1：推算值改为比对凭证明细行
  req(!('receiptPlatformRate' in r.closure), 'D1：closure.json 不得再有 receiptPlatformRate（不按费率还原）');
  req(r.closure.d1 && r.closure.d1.receipt && r.closure.d1.salary && r.closure.d1.invoice, 'D1：closure.json#d1 需配置 receipt/salary/invoice 明细行比对口径');
  req(r.closure.d1.sharedInvoice && r.closure.d1.sharedInvoice.mode === 'group', 'D1：合开票必须按单据组整体比对（sharedInvoice.mode=group），不按比例分摊');
  req((t.receipt.manageFee || []).every(f => !('rate' in f)), 'D1/D5：receipt.json#manageFee 不得再有 rate');
}

/** F-234：QAX 现金流项目标 verified=false；2026-12-27 收入类默认项目必须已登记且标 inflow=true */
function p2Cashflow(c) {
  const r = c.rules;
  req(r.cashflow.items.QAX && r.cashflow.items.QAX.verified === false, 'F-234：QAX 必须标 verified=false');
  const inItem = r.cashflow.inflowDefaultItem;
  req(typeof inItem === 'string' && inItem && r.cashflow.items[inItem] && r.cashflow.items[inItem].inflow === true,
    '现金流：cashflow.json#inflowDefaultItem 必须是已登记且 inflow=true 的收入类项目');
}

/** 异常注册表自洽：derivable 必须登记在 types */
function p2Exceptions(c) {
  const r = c.rules;
  for (const k of r.exceptions.derivable) req(r.exceptions.types[k], `exceptions.json#derivable 的 ${k} 未在 types 登记`);
  req(r.exceptions.derivable.includes('oa_voucher_over_alloc') &&
    r.exceptions.types.oa_voucher_over_alloc.alertAfterClosure === true,
  'exceptions.json 累计超占须保留独立核查提示，不能因单据闭环而漏报');
}

/**
 * 月结办理（2026-12-29 梅园裁决）：10 月前凭证已审核不可修改，历史月份只作正常提示、不阻断，问题在 10 月调整。
 * history.advisoryChecks=true 的账簿必须列明 closedPeriods（YYYY-MM）并写 advisoryNote，避免「只提示」口径静默失效。
 */
function p2ClosingSteps(c) {
  const books = ((c.rules || {}).closingSteps || {}).books || {};
  for (const [key, bc] of Object.entries(books)) {
    const hist = bc && bc.history;
    if (!hist || hist.advisoryChecks !== true) continue;
    req(Array.isArray(hist.closedPeriods) && hist.closedPeriods.length > 0,
      `月结 ${key}：history.advisoryChecks 开启时必须列出 closedPeriods（已审核只提示的月份）`);
    req(hist.closedPeriods.every(p => /^\d{4}-\d{2}$/.test(String(p))),
      `月结 ${key}：history.closedPeriods 期间格式应为 YYYY-MM`);
    req(typeof hist.advisoryNote === 'string' && hist.advisoryNote.trim().length > 0,
      `月结 ${key}：history.advisoryChecks 开启时必须填写 advisoryNote（只提示不阻断的说明）`);
  }
}

function p2FinanceBoard(c) {
  const f = c.rules.financeBoard;
  const code = s => typeof s === 'string' && /^\d+$/.test(s);
  const list = a => Array.isArray(a) && a.length && a.every(code);
  req(f && list(f.apDetailCodes) && list(f.extraCostCodes), 'finance-board.json 明细科目须为非空数字字符串数组');
  const codes = [f.cash, f.reserve, f.arMain, f.arRecv, f.staffLoan, f.apMain, ...f.apDetailCodes, ...f.extraCostCodes];
  req(codes.every(code) && new Set(codes).size === codes.length, 'finance-board.json 科目码须为不重复的数字字符串');
  req(f.apDetailCodes.every(s => s.startsWith(f.apMain)), 'finance-board.json 应付明细须从属应付主科目');
  const costs = [f.costPrefix, ...f.extraCostCodes];
  req(code(f.costPrefix) && !costs.some((a, i) => costs.some((b, j) => i !== j && a.startsWith(b))),
    'finance-board.json 结算额与追加成本科目范围不能重叠');
  req(typeof f.settlementKeyword === 'string' && f.settlementKeyword.trim() && !/[%_]/.test(f.settlementKeyword),
    'finance-board.json 结算额关键词不得为空或含通配符');
}

function p2Dashboard(c) {
  const accounts = c.rules.dashboard?.accounts;
  const directions = {
    cost: 'debit', expense: 'debit', taxSurcharge: 'debit', received: 'debit', paid: 'credit',
    funds: 'netDebit', arBalance: 'netDebit', apBalance: 'netCredit', taxPayable: 'netCredit',
  };
  req(accounts && Object.keys(accounts).length === Object.keys(directions).length, 'dashboard.json 指标未完整登记或含未知项');
  const disjoint = list => list.every((a, i) => list.every((b, j) => i === j || !a.startsWith(b)));
  for (const [key, direction] of Object.entries(directions)) {
    const rule = accounts[key];
    req(rule?.direction === direction, `dashboard.json ${key} 借贷方向错误`);
    const codes = rule.prefixes;
    req(Array.isArray(codes) && codes.length && codes.every(s => typeof s === 'string' && /^\d+$/.test(s)) && disjoint(codes),
      `dashboard.json ${key} 须为互不重叠的数字前缀`);
  }
  // 收款、付款和资金头寸有意共用部分科目，只有加总到同一成本指标的组必须互斥。
  req(disjoint(['cost', 'expense', 'taxSurcharge'].flatMap(k => accounts[k].prefixes)),
    'dashboard.json 成本、费用、税金及附加的前缀不能重叠');
}

module.exports = { p2Tolerance, p2Cashflow, p2Exceptions, p2ClosingSteps, p2FinanceBoard, p2Dashboard };
