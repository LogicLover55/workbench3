// 闭环：逐单 7 项检查矩阵；按检查项筛选未通过的单据
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';
import { docDetail } from './_detail.js';
import { label } from '../stores/app.js';
import { facet } from './_facets.js';


export default definePage({
  name: 'closure',
  title: '闭环',
  // 11-26 13:38：本模块不再有期间选择器，数据不按期间过滤（按闭环状态 / 检查项筛选显示）
  tabs: [{
    key: 'matrix', label: '闭环矩阵',
    paged: true,
    load: (ctx, pg) => api.v3.list('closure', ctx, pg),
    lead: d => ({ label: '单未闭环', value: Number(facet(d, 'state').open) || 0, tone: facet(d, 'state').open ? 'warn' : 'ok' }),
    kpis: d => [
      { key: 'closed', label: label('status', 'closed').label, value: Number(facet(d, 'state').closed) || 0, tone: 'ok', where: { 'f.state': 'closed' } },
      { key: 'open', label: '未闭环', value: Number(facet(d, 'state').open) || 0, tone: 'warn', where: { 'f.state': 'open' } },
      { key: 'exempt', label: '不参与', value: Number(facet(d, 'state').exempt) || 0, tone: 'muted', where: { 'f.state': 'exempt' } },
    ],
    chips: d => ((d.extra && d.extra.byCheck) || []).filter(c => c.fail).map(c => ({ key: c.key, label: (c.label || c.key) + ' 未过', count: Number(facet(d, 'failed')[c.key]) || c.fail, where: { 'f.failed': c.key } })),
    columns: [col.title('docNo', '单据', ['title', 'docNo'], ['docNo']), col.badge('processType', '流程类型', 'processType', ['processType']), col.text('project', '项目', ['project']),
      col.money('amountCents', '金额', ['amountCents']), col.badge('status', '状态', 'status', ['status']), col.steps(), col.bool('closed', '闭环', ['closed'])],
    rowKey: 'oaId', detail: docDetail,
    writes: [{ key: 'closure.recheck', scope: 'page' }],
  }],
});
