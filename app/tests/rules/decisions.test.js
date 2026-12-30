'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCents, cents, RuleInputError } = require('../../backend/domain/rules/_kit');
const { amountOf } = require('../../backend/domain/rules/oaAmount');
const { judge, needVoucher } = require('../../backend/domain/rules/needInvoice');
const { deductionOf, deductionState } = require('../../backend/domain/rules/deduction');
const { compute } = require('../../backend/domain/rules/status');

test('元转整数分，不把缺值当零，不静默舍入', () => {
  assert.equal(parseCents('￥1,234.50元'), 123450);
  assert.equal(parseCents('-0.01'), -1);
  assert.equal(parseCents('0.0'), 0);
  for (const raw of [null, '', '1.001', 'N/A']) assert.equal(parseCents(raw), null);
  assert.throws(() => cents(1.5), RuleInputError);
});

const amounts = { oaAmount: require('../../config/rules/oa-amount.json') };
test('普通报销优先取标题的第一笔，差旅只取指定字段，零元是有效金额', () => {
  const doc = { processType: 'report', title: '示例-12.34元-56元' };
  assert.equal(amountOf(doc, {}, amounts).amountCents, 1234);
  const trip = { ...doc, docNo: 'CLSQD000000' };
  assert.equal(amountOf(trip, { 金额: '9.00' }, amounts).ok, false);
  const result = amountOf(trip, { 总金额合计: '0.00' }, amounts);
  assert.equal(result.kind, 'ctrip');
  assert.equal(result.amountCents, 0);
});

test('资金计划缺指定字段时不能回退到标题或已存金额，其他类无需金额', () => {
  const plan = { processType: 'payment', docNo: 'XMBZJJHSQ000000', title: '示例-50元',
    amountCents: 5000, amountSource: 'form' };
  assert.equal(amountOf(plan, {}, amounts).code, amounts.oaAmount.blockCode);
  assert.equal(amountOf(plan, { 金额: '1.01' }, amounts).amountCents, 101);
  assert.equal(amountOf({ processType: 'other' }, {}, amounts, { labelMap: {} }).notRequired, true);
});

const types = { processTypes: {
  actions: { notApplicable: 'skip', manualNeedDefault: 'request', unknownType: 'classify' },
  types: { loan: { needsInvoice: false, needVoucher: true }, report: { needsInvoice: true } },
} };
test('人工结论优先，未知类型留给人工判断，免票不等于免凭证', () => {
  const loan = { processType: 'loan' };
  assert.equal(judge(loan, types).need, false);
  assert.equal(needVoucher('loan', types), true);
  assert.equal(judge({ ...loan, needsInvoiceFinal: 1 }, types).action, 'request');
  assert.equal(judge({ processType: 'report', needsInvoiceFinal: 0 }, types).need, false);
  assert.equal(judge({ processType: 'unknown' }, types).need, null);
});

const tax = { status: { deduction: { skipZeroTax: true } },
  deduction: { deductibleTypes: ['A'], nonDeductibleTypes: ['B', 'C'], preferNonDeductibleTypes: ['C'] } };
test('未返回抵扣额、零税额、不可抵扣冲突和未知票种分开处理', () => {
  const invoices = [
    { invoiceNo: 'missing', invoiceType: 'A', taxCents: 1 },
    { invoiceNo: 'zero', invoiceType: 'A', taxCents: 0 },
    { invoiceNo: 'conflict', invoiceType: 'B', deductibleCents: 1 },
    { invoiceNo: 'unknown', invoiceType: 'X' },
  ];
  const state = deductionState(invoices, tax);
  assert.equal(state.ok, false);
  assert.deepEqual(state.missingNos, ['missing']);
  assert.deepEqual(state.conflictNos, ['conflict']);
  assert.deepEqual(state.unregisteredNos, ['unknown']);
  assert.equal(deductionOf(invoices[1], tax).cents, 0);
});

test('优先不抵扣仍须等易税的明确结果，零和非零回执均可识别', () => {
  const inv = { invoiceType: 'C', taxCents: 5 };
  assert.equal(deductionOf(inv, tax).state, 'missing');
  for (const value of [0, 5]) assert.equal(deductionOf({ ...inv, deductibleCents: value }, tax).cents, value);
});

const R = { status: require('../../config/rules/status.json') };
test('相同免票条件下，需凭证、待回写和已闭环是不同结果', () => {
  const oa = { need: false, needVoucher: true };
  assert.equal(compute({ oa: { need: false } }, R).status, 'not_applicable');
  assert.equal(compute({ oa }, R).status, 'waiting_voucher');
  const voucher = { boundCount: 1 };
  assert.equal(compute({ oa, voucher }, R).status, 'waiting_writeback');
  assert.equal(compute({ oa, voucher, writeback: { ok: true } }, R).status, 'closed');
});

test('少一分先补票，等额或明确豁免才进入凭证环节', () => {
  const ctx = { oa: { need: true }, invoices: [{ collectionStatus: R.status.collection.collectedCode }],
    deduction: { ok: true } };
  const check = (diffCents, waived = false) => compute({ ...ctx, coverage: { compared: true, diffCents, waived } }, R);
  assert.deepEqual(check(1).blockers, ['invoice_amount_short']);
  assert.equal(check(0).status, 'waiting_voucher');
  assert.equal(check(1, true).status, 'waiting_voucher');
});
