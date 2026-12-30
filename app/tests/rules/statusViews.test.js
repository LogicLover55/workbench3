'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ROOT, RULE_FILES, readJson } = require('../../backend/app/config');
const status = require('../../backend/domain/rules/status');
const { buildLabels } = require('../../backend/app/metaLabels');
const { doneStatuses, isTerminalStatus, needOfRow } = require('../../frontend/src/lib/steps.js');
const runtime = require('../../backend/app/queries/_runtime');
const sm = require('../../backend/app/queries/statusModel');
const workbench = require('../../backend/app/queries/workbench');
const verify = require('../../backend/app/queries/oaVerifyContext');
const readModel = require('../../backend/api/p4/readModel');
const { createApi } = require('../../backend/api/p4/aggregates');
const { auditModel } = require('../../tools/audit_caliber_conflicts');

const R = Object.fromEntries(Object.entries(RULE_FILES).map(([k, file]) => [k, readJson(file)]));
const cfg = { root: ROOT, rules: R, app: { thresholds: { amountToleranceCents: 0 }, externalWrite: { enabled: false } },
  books: { books: [{ key: 'demo', label: 'Demo', yishui: { proId: 'demo' } }] }, oaFieldMap: { map: {} } };

test('终态取自元数据，免流程是终态子集，未知状态不吞掉阻断', () => {
  const states = { ...R.status.states, synthetic: { group: 'done', todo: true } };
  const rules = { status: { ...R.status, states } };
  const { viewOf } = status.createStatusReader(rules);
  const labels = buildLabels({ ...cfg, rules: { ...R, ...rules } }).status;
  const done = status.doneStates(rules);
  assert.ok(done.includes('synthetic'));
  assert.deepEqual(viewOf('synthetic'), { known: true, terminal: true, exempt: false, todo: false });
  assert.deepEqual(doneStatuses(labels), done);
  for (const code of status.exemptStates(rules)) assert.ok(done.includes(code));
  for (const code of done) {
    assert.equal(labels[code].todo, false);
    assert.equal(labels[code].exempt, status.exemptStates(rules).includes(code));
    assert.equal(needOfRow({ status: code }, labels, () => true), null);
  }
  for (const code of [null, 'unknown']) {
    assert.deepEqual(viewOf(code), { known: false, terminal: false, exempt: false, todo: false });
    assert.equal(isTerminalStatus(code, states), false);
    assert.equal(needOfRow({ status: code }, states, () => true), 'blocked');
  }
});

// 只提供本组用到的合成行。查询运行时和 P4 共用同一个只读替身，不创建 SQLite 连接。
function fixture({ manual = [], amounts = [null], allocations = [], shared = false, posted = false, advisory = false,
  processType = R.status.processTypeKeys.report, stored = [], drafts = [], binds = [] } = {}) {
  const docs = amounts.map((amount, i) => ({
    id: i + 1, doc_no: 'TEST-' + (i + 1), project: 'demo', process_type: processType, title: 'Demo',
    business_scope: R.status.inScopeCode, needs_invoice_final: 1, business_date: '2026-01-01',
    amount_cents: amount, amount_source: R.oaAmount.formSourceCodes[0],
  }));
  const vouchers = allocations.map((n, i) => ({
    id: i + 1, oa_id: 1, voucher_id: i + 1, voucher_no: i + 1, allocation_cents: n,
    posting_status: posted ? 'posted' : null,
    fiscal_year: 2026, period: 1, book: 'demo', process_type: processType, debit_cents: n, credit_cents: n,
  }));
  const invoices = shared || posted ? [{
    id: 1, invoice_no: 'TEST-INV', invoice_type: R.deduction.deductibleTypes[0], collection_status: R.status.collection.collectedCode,
    amount_cents: 95, tax_cents: 5, total_cents: 100, deductible_cents: posted ? 5 : null, rel_confirmed: 1,
    source_type: posted ? R.exceptions.derive.yishuiSourceType : null,
  }] : [];
  function rows(sql) {
    if (/FROM v3_voucher_draft\b/.test(sql)) return drafts;
    if (/FROM v3_voucher_bind_active\b/.test(sql)) return binds;
    if (/FROM v3_exception_item\b/.test(sql)) return stored;
    if (/FROM v3_oa_document\b/.test(sql)) return docs;
    if (/FROM v3_manual_decision/.test(sql) && /manual_no_action/.test(sql)) {
      return manual.map(id => ({ object_id: id, decision_type: 'manual_no_action', note: 'demo' }));
    }
    if (/FROM v3_oa_voucher_relation_active\b|FROM v3_ncc_voucher_active\b/.test(sql)) return vouchers;
    if (/FROM v3_invoice\b/.test(sql)) return invoices;
    if (posted && /FROM v3_invoice_voucher_relation_active\b/.test(sql)) return [{ ...vouchers[0], invoice_id: 1 }];
    if (posted && /FROM v3_yishui_invoice_line\b/.test(sql)) return [{
      id: 1, inv_no: invoices[0].invoice_no, pro_id: 'demo', book_period: '2026-01', book_no: '1',
      amount_tax_cents: 100, deduction_cents: 5, operate_status: R.yishuiStatus.submitted[0], fetched_at: '2026-01-31',
    }];
    if (/FROM v3_oa_invoice_relation\b/.test(sql)) return docs.flatMap(d => invoices.map(i => ({ ...i, oa_id: d.id })));
    return [];
  }
  const db = { readOnlyMode: true, prepare: sql => ({
    get: id => {
      if (/PRAGMA data_version/.test(sql)) return { data_version: 1 };
      if (/FROM v3_oa_document WHERE id=/.test(sql)) return docs.find(d => d.id === id);
      return {};
    },
    all: () => rows(sql),
  }) };
  const history = { advisoryChecks: true, closedPeriods: ['2026-01'] };
  const config = advisory ? { ...cfg, rules: { ...R, closingSteps: { books: { demo: { history } } } } } : cfg;
  runtime.init({ cfg: config, db });
  const model = readModel.getModel(config, db);
  for (const d of docs) {
    const state = model.docState.get(d.id);
    assert.equal(state.error, null);
    assert.equal(state.status, sm.ctxOf(d.id).status.status);
    assert.deepEqual(state.statusView, sm.ctxOf(d.id).statusView);
  }
  const api = createApi(config, db);
  const get = (path, query) => api.handle('GET', '/api/v3/' + path, new URLSearchParams(query)).body.data;
  const board = get('todo-board').columns.flatMap(c => c.items);
  const cell = (step, period = '2026-01') => get('closing-grid/cell', { book: 'demo', period, step });
  return { model, chain: id => get('docs/' + id + '/chain'), board, cell, audit: auditModel(config, model) };
}

test.afterEach(() => { runtime.close(); readModel.resetModel(); });

test('两套读模型对合并草稿主从单使用相同历史、活动状态和绑定次数，作废不产生不平告警', () => {
  const merged = { oa_id: 1, oa_ids: '[1,2,2]', book: 'demo' };
  const drafts = [
    { ...merged, id: 1, status: 'entered', total_debit_cents: 100, total_credit_cents: 100 },
    { ...merged, id: 2, status: 'cancelled', total_debit_cents: 100, total_credit_cents: 0 },
    { ...merged, id: 3, status: 'confirmed', total_debit_cents: 50, total_credit_cents: 50 },
  ];
  const { model } = fixture({ amounts: [50, 50], drafts, binds: [merged] });
  for (const id of [1, 2]) {
    const { voucher } = sm.ctxOf(id);
    assert.equal(voucher.draftStatus, 'entered');
    assert.equal(voucher.activeDraftStatus, 'confirmed');
    assert.equal(voucher.boundCount, 1);
    assert.equal(model.draftByOa.get(id).id, 1);
    const bound = model.docState.get(id).closure.checks.find(c => c.key === 'voucher_bound');
    assert.equal(bound.detail.draftStatus, voucher.draftStatus);
    assert.equal(bound.detail.boundCount, voucher.boundCount);
  }
  assert.equal(model.reasons.get('voucher_unbalanced')?.size || 0, 0);
});

test('人工结单保留原始证据并清空单据待办原因，移除人工决定后恢复金额阻断', () => {
  const { model, chain, audit } = fixture({ manual: [1] });
  const block = R.oaAmount.blockCode;
  const state = model.docState.get(1);
  assert.equal(state.status, R.status.flow.manualNoAction[0]);
  assert.ok(sm.ctxOf(1).exceptions.some(e => e.type === block));
  assert.equal(needOfRow(state, R.status.states, () => true), null);
  assert.deepEqual(state.reasonKeys, []);
  assert.deepEqual(audit.conflicts, []);
  assert.deepEqual(audit.dormant.map(d => d.oaId), [1]);
  assert.ok(sm.exceptionModel().items.some(e => e.exception_type === block));
  assert.deepEqual(sm.exceptionModel().open, []);
  assert.deepEqual(workbench.summary().exceptions, { open: 0, handling: 0, total: 1 });
  assert.equal(workbench.todos().total, 0);
  assert.equal(workbench.closureMatrix({ onlyFailed: '1' }).total, 0);
  const row = workbench.todos({ onlyTodo: false }).items[0];
  assert.deepEqual(row.statusView, state.statusView);
  assert.equal(row.exceptionCount, 0);
  assert.deepEqual(row.flags, []);
  const detail = chain(1);
  assert.deepEqual(detail.statusView, state.statusView);
  assert.deepEqual(detail.blockers, []);
  assert.deepEqual(detail.exceptions, []);
  assert.ok(detail.rawExceptions.some(e => e.type === block));
  assert.ok(detail.steps.length && detail.steps.every(step => step.state === 'skip'));
  const restored = fixture();
  const active = restored.model.docState.get(1);
  assert.equal(active.status, R.status.flow.invoiceAbsent[0]);
  assert.ok(sm.exceptionModel().open.some(e => e.exception_type === block));
  assert.equal(workbench.summary().exceptions.open, 1);
  assert.equal(workbench.todos().total, 1);
  assert.ok(active.reasonKeys.includes(block));
  assert.equal(needOfRow(active, R.status.states, row => row.reasonKeys.includes(block)), 'blocked');
  assert.ok(restored.chain(1).blockers.some(b => b.key === block));
  assert.deepEqual(restored.audit.conflicts, []);
  assert.deepEqual(restored.audit.dormant, []);
});

test('分摊缺省回退单据金额，显式零保持不变，累计超一分触发异常，开票流程豁免', () => {
  const type = 'oa_voucher_over_alloc';
  for (const [allocations, over, processType] of [[[60, 41], true], [[60, 40], false], [[100, 0], false],
    [[null, 1], true], [[100, 100], false, R.closure.d1.invoice.processType]]) {
    const { model, board, chain } = fixture({ amounts: [100], allocations, processType });
    assert.deepEqual(sm.ctxOf(1).voucher.allocations.map(v => v.allocationCents), allocations.map(n => n ?? 100));
    const open = sm.exceptionModel().open.some(x => x.exception_type === type);
    assert.equal(open, over);
    const key = model.board.exceptionReason[type] || 'exc:' + type;
    assert.equal(model.docState.get(1).exceptions.some(x => x.type === type), over);
    assert.equal(chain(1).blockers.some(b => b.key === key), over);
    assert.equal(board.some(x => x.key === key && x.count === 1), over);
    if (over) assert.equal(board.find(x => x.key === 'inProgress').count, 0);
  }
});

test('两张凭证分别平衡但合计超占时，保留独立告警，不重开已闭环单据', () => {
  const type = 'oa_voucher_over_alloc';
  for (const [second, resolved] of [[40, false], [41, false], [41, true]]) {
    const stored = resolved ? [{ id: 1, exception_type: type, object_type: 'oa', object_id: '1', status: 'resolved' }] : [];
    const { model, chain } = fixture({ amounts: [100], allocations: [60, second], posted: true, stored });
    const ctx = sm.ctxOf(1);
    assert.equal(ctx.status.status, R.status.flow.closed[0]);
    assert.deepEqual(ctx.voucher.checks.map(v => v.diff), [0, 0]);
    assert.deepEqual(ctx.auditAlerts.map(e => e.type), second > 40 ? [type] : []);
    assert.deepEqual(sm.exceptionModel().open.filter(e => e.auditAlert).map(e => e.exception_type),
      second > 40 && !resolved ? [type] : []);
    assert.deepEqual(model.docState.get(1).reasonKeys, []);
    assert.deepEqual(chain(1).blockers, []);
    assert.equal(workbench.todos().total, 0);
    assert.equal(workbench.closed().total, 1);
    assert.equal(workbench.todos({ onlyTodo: false }).items[0].exceptionCount, 0);
  }
});

test('共享发票按票计一次，任意一张单据结单后另一张仍可追查', () => {
  for (const id of [1, 2]) {
    const { model, chain, board } = fixture({ manual: [id], amounts: [50, 50], shared: true });
    const key = model.board.exceptionReason.deduction_missing;
    assert.deepEqual(model.docState.get(id).reasonKeys, []);
    assert.ok(chain(3 - id).blockers.some(b => b.key === key));
    assert.equal(board.find(x => x.key === key).count, 1);
    const active = sm.exceptionModel().open.filter(x => x.exception_type === 'deduction_missing');
    assert.deepEqual(active.map(x => x.object_id), ['TEST-INV']);
    assert.deepEqual(active.map(x => x.oaId), [3 - id]);
    assert.deepEqual(chain(id).blockers, []);
    assert.deepEqual(workbench.docDetail(id).exceptions, []);
    assert.deepEqual(verify.context(id).exceptions, []);
    assert.ok(workbench.docDetail(3 - id).exceptions.some(e => e.exception_type === 'deduction_missing'));
    assert.ok(verify.context(3 - id).exceptions.some(e => e.type === 'deduction_missing'));
  }
  const { board, model } = fixture({ manual: [1, 2], amounts: [50, 50], shared: true });
  assert.ok(sm.exceptionModel().items.some(x => x.exception_type === 'deduction_missing'));
  assert.deepEqual(sm.exceptionModel().open, []);
  assert.equal(board.some(x => x.key === model.board.exceptionReason.deduction_missing), false);
});

test('保留历史处置和独立异常，不把人工关闭的记录重新打开', () => {
  const stored = [
    { id: 1, exception_type: R.oaAmount.blockCode, object_type: 'oa', object_id: '1', status: 'resolved' },
    { id: 2, exception_type: 'synthetic', object_type: 'sync', object_id: '2', status: 'handling' },
  ];
  for (const manual of [[], [1]]) {
    fixture({ manual, stored });
    const { items, open } = sm.exceptionModel();
    assert.equal(items.find(x => x.id === 1).status, 'resolved');
    assert.deepEqual(open.map(x => x.id), [2]);
    assert.deepEqual(workbench.summary().exceptions, { open: 0, handling: 1, total: 2 });
  }
});

test('月结仍按原配置和业务月筛选，历史已审核月只提示，超占不改变闭环门禁', () => {
  const shared = { amounts: [50, 50], shared: true, manual: [2] };
  const live = fixture(shared);
  assert.deepEqual(live.cell('deduction').docs.map(d => d.oaId), [1]);
  assert.equal(live.cell('deduction').cell.stuck, 1);
  assert.equal(live.cell('deduction', '2026-02').cell.stuck, 0);
  const historical = fixture({ ...shared, advisory: true }).cell('deduction');
  assert.equal(historical.cell.stuck, 0);
  assert.equal(historical.cell.notes, 1);
  assert.equal(historical.cell.done, true);
  const over = fixture({ amounts: [100], allocations: [60, 41] });
  assert.equal(over.cell('closure').cell.stuck, 0);
});
