'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, ConfigError } = require('../../backend/app/config');
const { books } = require('../../backend/app/configValidators/core');
const { p2StatusExempt, p2OaAmount, p2VoucherTodo } = require('../../backend/app/configValidators/oa');
const { p2Tolerance, p2FinanceBoard, p2Exceptions } = require('../../backend/app/configValidators/finance');
const { p2D2, p2YishuiProjects } = require('../../backend/app/configValidators/invoice');
const { p2LeafSideRule } = require('../../backend/app/configValidators/voucher');

function bad(validate, cfg, pattern) {
  assert.throws(() => validate(cfg), { name: ConfigError.name, message: pattern });
}

test('公开配置可直接校验，规则深层对象只读', () => {
  const cfg = load({ fresh: true });
  assert.ok(Object.isFrozen(cfg.rules.oaAmount.kinds.list[0].match));
});

test('携程单号规则不能误用脱敏 ID 或匹配任意流程', () => {
  const { oaAmount, processTypes, exceptions, processClassify } = load().rules;
  const cfg = { rules: { oaAmount: structuredClone(oaAmount), processTypes, exceptions, processClassify } };
  const match = cfg.rules.oaAmount.kinds.list.find(k => k.key === 'ctrip').match;
  p2OaAmount(cfg);
  for (const docNoPattern of ['^ID', '.*', '^OTHER']) {
    match.docNoPattern = docNoPattern;
    bad(p2OaAmount, cfg, /CLSQD/);
  }
  const classify = cfg.rules.processClassify = structuredClone(processClassify);
  classify.reportTypes.find(t => t.label === classify.ctripReportType).docNo = match.docNoPattern = '.*';
  bad(p2OaAmount, cfg, /CLSQD/);
});

test('终态可以不免流程，免流程状态必须存在且为终态', () => {
  const status = { states: { paid: { group: 'done' }, skip: { group: 'done' }, todo: { group: 'wait' } },
    exemptStates: ['skip'] };
  p2StatusExempt({ rules: { status } });
  for (const exemptStates of [[], ['todo'], ['skip', 'unknown']]) {
    bad(p2StatusExempt, { rules: { status: { ...status, exemptStates } } }, /exemptStates/);
  }
});

test('零容差分别约束闭环、对账和匹配，任一放宽一分都报错', () => {
  const rules = {
    closure: { toleranceCents: 0, d1: { receipt: {}, salary: {}, invoice: {}, sharedInvoice: { mode: 'group' } } },
    compare: { toleranceCents: 0 }, matching: { thresholds: { amountToleranceCents: 0 } },
  };
  const cfg = { rules, templates: { receipt: {} } };
  p2Tolerance(cfg);
  for (const section of ['closure', 'compare', 'matching']) {
    const copy = structuredClone(cfg);
    if (section === 'matching') copy.rules.matching.thresholds.amountToleranceCents = 1;
    else copy.rules[section].toleranceCents = 1;
    bad(p2Tolerance, copy, /零容差/);
  }
});

test('抵扣分类互斥，优先不抵扣必须是不可抵扣的子集', () => {
  const deduction = structuredClone(load().rules.deduction);
  const cfg = { rules: { deduction } };
  p2D2(cfg);
  deduction.preferNonDeductibleTypes = ['unknown'];
  bad(p2D2, cfg, /子集/);
  deduction.nonDeductibleTypes.push(deduction.deductibleTypes[0]);
  bad(p2D2, cfg, /重叠/);
});

test('账簿支持新增键，重复 key、pk 或非数字项目号均应报错', () => {
  const book = { key: 'sample_1', pk: 'a', ncc: { orgPk: 'x' }, yishui: { proId: '100' } };
  const other = { ...book, key: 'sample_2', pk: 'b' };
  const pair = patch => ({ books: { books: [book, { ...other, ...patch }] } });
  books(pair({}));
  bad(books, pair({ key: book.key }), /key 重复/);
  bad(books, pair({ pk: book.pk }), /pk 重复/);
  bad(books, pair({ yishui: { proId: 'x' } }), /proId/);
  const cfg = pair({ inScope: true });
  cfg.books.scope = { defaultBook: other.key };
  books(cfg);
  for (const key of ['unknown', book.key, null]) {
    cfg.books.scope.defaultBook = key;
    bad(books, cfg, /defaultBook/);
  }
});

test('成本追加项目不能覆盖主项目，跨主体不得混入发票明细', () => {
  const { books, rules } = load();
  const check = patch => {
    const yishuiProjects = structuredClone(rules.yishuiProjects);
    const other = yishuiProjects.books.flatMap(b => b.extraCosts || []).find(e => !e.invoiceDetail);
    patch(yishuiProjects.books, other);
    bad(p2YishuiProjects, { books, rules: { yishuiProjects } }, /yishui-projects/);
  };
  check(list => list.push(list[0]));
  check(list => { list[0].key = 'absent'; });
  check((_, e) => { e.proId = Number(books.books[0].yishui.proId); });
  check((_, e) => { e.invoiceDetail = true; });
  check((_, e) => { e.proId = 'bad'; });
});

test('看板拒绝科目重复、错挂、范围重叠和模糊关键词', () => {
  const f = load().rules.financeBoard;
  for (const patch of [{ cash: f.reserve }, { reserve: 1 }, { apDetailCodes: [] },
    { apDetailCodes: ['99'] }, { extraCostCodes: [f.costPrefix + '01'] },
    { extraCostCodes: ['11', '1101'] }, { settlementKeyword: '%' }, { settlementKeyword: '' }]) {
    bad(p2FinanceBoard, { rules: { financeBoard: { ...f, ...patch } } }, /finance-board/);
  }
});

test('累计占用异常不能随单据闭环而消失', () => {
  const exceptions = structuredClone(load().rules.exceptions);
  exceptions.types.oa_voucher_over_alloc.alertAfterClosure = false;
  bad(p2Exceptions, { rules: { exceptions } }, /累计超占/);
});

test('凭证待办必须唯一分组且只含可操作状态', () => {
  const status = { inScopeCode: 'active', states: { ready: { todo: true, group: 'pending' },
    ended: { todo: true, group: 'done' }, quiet: { todo: false, group: 'pending' } } };
  const group = { key: 'voucher', states: ['ready'] };
  const cfg = todoGroups => ({ rules: { status: { ...status, todoGroups } } });
  p2VoucherTodo(cfg([group]));
  for (const states of [[], ['ready', 'ready'], ['ended'], ['quiet'], ['missing']]) {
    bad(p2VoucherTodo, cfg([{ ...group, states }]), /凭证待办/);
  }
  bad(p2VoucherTodo, cfg([group, group]), /凭证待办/);
  bad(p2VoucherTodo, cfg([]), /凭证待办/);
});

test('凭证明细科目的借贷后缀不得相同', () => {
  const leafSideRule = { codePrefixes: ['123'], debitSuffix: '1', creditSuffix: '2',
    debitName: 'D', creditName: 'C', exceptionSummaryKeywords: [] };
  const cfg = { rules: { voucherCheck: { leafSideRule } } };
  p2LeafSideRule(cfg);
  leafSideRule.creditSuffix = '1';
  bad(p2LeafSideRule, cfg, /不同数字后缀/);
});
