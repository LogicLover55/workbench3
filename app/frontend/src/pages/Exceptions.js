// 异常中心：按原因归类的卡片（数量、说明、规则/fact，可展开清单、导出 Excel）+ 逐条明细
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';
import { docDetail } from './_detail.js';
import { label } from '../stores/app.js';
import ReasonCards from '../components/ReasonCards.js';
import { facet } from './_facets.js';

const by = (d, c) => (d.items || []).filter(x => x.column === c).reduce((s, x) => s + x.count, 0);

export default definePage({
  name: 'exceptions',
  title: '异常中心',
  period: false,  // P4 二次修订：异常中心原因卡片与逐条明细都是当前未决状态，没有期间概念，不显示期间、不按期间取数
  tabs: [
    {
      key: 'reasons', label: '按原因', component: ReasonCards,
      load: ctx => api.v3.reasons(ctx),
      lead: d => ({ label: '条未决异常', value: d.total || 0, tone: d.total ? 'danger' : 'ok' }),
      kpis: d => [
        { key: 'decide', label: '需要你决定', value: by(d, 'decide'), tone: 'danger' },
        { key: 'wait', label: '等数据', value: by(d, 'wait'), tone: 'warn' },
        { key: 'grey', label: ((d.items || []).find(x => x.grey) || {}).label || label('flag', 'out_of_scope').label, value: (d.items || []).filter(x => x.grey).reduce((s, x) => s + x.count, 0), tone: 'muted' },
      ],
      detail: docDetail,
    },
    {
      key: 'list', label: '逐条明细', paged: true,
      load: (ctx, pg) => api.v3.list('exceptions', ctx, pg),
      lead: d => ({ label: '条未决异常', value: Object.values(facet(d, 'exception_type')).reduce((s, n) => s + n, 0), tone: d.total ? 'danger' : 'ok' }),
      kpis: d => Object.entries(facet(d, 'exception_type')).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t, n]) => ({ key: t, label: label('exception', t).label, value: n, tone: 'danger', where: { 'f.exception_type': t } })),
      columns: [
        col.badge('exception_type', '原因', 'exception', ['exception_type'], { labelOf: r => r.label || null }),
        col.text('docNo', '对象', ['docNo', 'object_id']), col.text('object_type', '类型', ['object_type']),
        col.money('amountCents', '金额', ['amountCents']), col.text('reason', '说明', ['reason'], { max: 60 }),
        col.text('recommended_action', '建议', ['recommended_action'], { max: 40 }), col.date('created_at', '发现于', ['created_at']),
      ],
      rowKey: 'id',
      detail: { title: r => r.label || label('exception', r.exception_type).label, code: r => r.docNo || r.object_id, sections: r => (r.object_type === 'oa' ? [{ type: 'chain', oaId: r.object_id }] : [{ type: 'kv', title: '字段', data: r }]) },
      // 2026-12-03 第 6 批：异常处置。object_type='oa' 的行才给单据级出口（其余对象没有这组接口）
      // 2026-12-23：原「人工核实金额」「定性差额」两个按钮合并为统一「人工核实」面板（诊断 + 多情形裁定 + 撤销）
      writes: [{ key: 'workbench.resolveException', scope: 'row' }, { key: 'workbench.resolveException', scope: 'batch' },
        { key: 'oa.manualDecide', scope: 'row', when: r => r.object_type === 'oa' }],
    },
  ],
});
