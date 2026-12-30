'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { auditModel } = require('../../tools/audit_caliber_conflicts');

const cfg = { rules: { status: { states: { final: { group: 'done' }, active: { group: 'todo' } } },
  oaAmount: { blockCode: 'missing_amount' } } };
function audit(...rows) {
  return auditModel(cfg, {
    docs: rows.map((_, id) => ({ id, doc_no: 'mock-' + id })),
    docState: new Map(rows.map((row, id) => [id, { inScope: true, amount: { ok: false }, ...row }])),
  });
}

test('已终结的缺金额单据仅作观察，活动原因残留必须报冲突', () => {
  const { conflicts, dormant } = audit({ status: 'final' }, { status: 'final', reasonKeys: ['stale'] });
  assert.deepEqual(conflicts.map(c => [c.oaId, c.type]), [[1, 'terminal_with_reason']]);
  assert.deepEqual(dormant.map(d => d.oaId), [0, 1]);
});

test('未终结且金额缺失时须挂配置中的阻断码，排除范围外和无需金额的单据', () => {
  const { conflicts, dormant } = audit(
    { status: 'active', reasonKeys: ['unrelated'] },
    { status: 'active', reasonKeys: ['missing_amount'] },
    { status: 'active', amount: { ok: false, notRequired: true } },
    { status: 'active', inScope: false },
  );
  assert.deepEqual(conflicts.map(c => [c.oaId, c.type, c.expect]), [[0, 'open_amount_block_missing_reason', 'missing_amount']]);
  assert.deepEqual(dormant, []);
});
