'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { needOfRow, stepsOfRow } = require('../../frontend/src/lib/steps.js');

const status = {
  active: { label: '进行中', group: 'pending', todo: true },
  finished: { label: '结束', group: 'done', todo: true },
  waived: { label: '结束', group: 'done', exempt: true },
  stopped: { label: '异常', group: 'exception', todo: true },
};
const states = row => stepsOfRow(row, status).map(s => s.state);

test('新增状态可以按分组完成、免流程、阻断或待办，凭证仍按三段事实显示', () => {
  assert.deepEqual(states({ processingStatus: 'finished' }), Array(4).fill('done'));
  assert.deepEqual(states({ processing_status: 'waived' }), Array(4).fill('skip'));
  assert.equal(states({ status: 'stopped' })[0], 'blocked');
  assert.equal(needOfRow({ status: 'active' }, status), 'wait');
  assert.equal(needOfRow({ status: 'stopped' }, status), 'blocked');
  assert.equal(needOfRow({ status: 'unknown' }, status, () => true), 'blocked');
  assert.deepEqual(states({ chain: { oa: true, yishui: false, writeback: null } }), ['done', 'current', 'skip']);
});

test('单据行优先使用本次响应的 statusView，终态不显示活动阻断标签', async t => {
  const { app } = await import('../../frontend/src/stores/app.js');
  const { DOC_COLS, docChips } = await import('../../frontend/src/pages/Index.js');
  const previous = app.labels;
  t.after(() => { app.labels = previous; });
  app.labels = { status, flags: { legacy: { blocking: true, label: '阻断' } } };
  const row = { status: 'active', flags: ['legacy'], reasonLabel: '旧原因' };
  const blocked = docChips({}, [row]).find(c => c.key === 'blocked');
  assert.equal(blocked.filter(row), true);
  assert.ok(DOC_COLS[0].sub(row).some(part => part.text === '阻断'));
  row.statusView = { known: true, terminal: true, exempt: true, todo: false };
  assert.equal(blocked.filter(row), false);
  assert.deepEqual(DOC_COLS[0].sub(row), []);
  assert.deepEqual(states(row), Array(4).fill('skip'));
  assert.deepEqual(row.flags, ['legacy']);
});

test('待办数字只加非终态 todo，状态卡保留未知码并合并同名状态下钻', async t => {
  const { app } = await import('../../frontend/src/stores/app.js');
  const { pendingOf, statusFacetKpis } = await import('../../frontend/src/pages/_facets.js');
  const previous = app.labels;
  t.after(() => { app.labels = previous; });
  app.labels = { status };
  const d = { facets: { status: { waived: 2, active: 3, finished: 5, stopped: 7, unknown: 11 } } };
  assert.equal(pendingOf(d), 10);
  const cards = statusFacetKpis(d);
  assert.deepEqual(cards.map(c => c.value), [3, 7, 7, 11]);
  assert.equal(cards[2].where['f.status'], 'finished,waived');
  assert.equal(cards[3].label, 'unknown');
});
