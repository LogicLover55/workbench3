// 易税比对：成本（易税表头科目 ↔ NCC 借方发生额，零容差）、进项、销项；成本行可下钻 NCC 分录
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { pick } from '../lib/pick.js';
import { col } from './_cols.js';

const load = ctx => api.compare.overview(ctx);
const lead = d => { const v = pick(d, 'cost.totals.diffCents'); return { label: '成本差额（易税 − NCC，容差 0）', value: v, money: true, tone: v ? 'danger' : 'ok' }; };
const kpis = d => [
  { key: 'ys', label: '易税成本', value: pick(d, 'cost.totals.ysCents'), money: true },
  { key: 'ncc', label: 'NCC 借方', value: pick(d, 'cost.totals.nccDrCents'), money: true },
  { key: 'diff', label: '有差额科目', value: ((d.cost && d.cost.rows) || []).filter(r => r.diffCents).length, tone: 'danger', filter: r => !!r.diffCents },
];

export default definePage({
  name: 'compare',
  title: '易税比对',
  period: true,
  tabs: [
    {
      key: 'cost', label: '成本', source: 'overview', load, lead, kpis, rows: d => (d.cost && d.cost.rows) || [],
      columns: [col.text('code', '科目编码', ['code']), col.text('name', '科目', ['name'], { max: 40 }), col.money('ysCents', '易税', ['ysCents']), col.money('nccDrCents', 'NCC 借方', ['nccDrCents'], { side: 'dr' }), col.money('diffCents', '差额', ['diffCents'])],
      rowKey: 'code',
      detail: { title: r => r.name || r.code, code: r => r.code, load: (r, ctx) => api.compare.drill(ctx, r.code), sections: (r, d) => [{ type: 'kv', title: '比对', data: r }, { type: 'table', title: 'NCC 分录', rows: (d && d.lines) || [], id: 'cmp.lines' }] },
    },
    { key: 'purchase', label: '进项', source: 'overview', load, lead, rows: d => pick(d, 'purchase.ys.bySeller') || [] },
    { key: 'sales', label: '销项', source: 'overview', load, lead, rows: d => pick(d, 'sales.ys.byPurchaser') || [] },
  ].map(t => ({ ...t, writes: [{ key: 'compare.refresh', scope: 'page' }, { key: 'compare.refreshBalance', scope: 'page' }] })),
});
