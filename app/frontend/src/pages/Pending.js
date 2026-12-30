// 待判单据：项目归属人工确认 / 忽略（写操作并行期禁用）
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';
import { facet } from './_facets.js';
import { app } from '../stores/app.js';
import { fieldName } from '../lib/labels.js';

const COUNT_NAMES = { needing: '待判定', inferred: '可推断', ignored: '已忽略', decided: '已判定', total: '合计' };

export default definePage({
  name: 'pending',
  title: '待判单据',
  period: false,  // 待判池是当前待办状态，不按期间
  tabs: [{
    key: 'pool', label: '待判池', paged: true,
    load: (ctx, pg) => api.v3.list('pending', ctx, pg),
    chips: d => ['needing', 'inferred', 'ignored'].map(g => ({ key: g, label: COUNT_NAMES[g], count: Number(facet(d, 'group')[g]) || 0, where: { 'f.group': g } })),
    lead: d => ({ label: '单等待判定项目归属', value: Number(facet(d, 'group').needing) || 0, tone: 'warn' }),
    kpis: d => Object.entries((d.extra && d.extra.counts) || {}).filter(([, v]) => typeof v === 'number').map(([k, v]) => ({ key: k, label: COUNT_NAMES[k] || fieldName(app.labels, k), value: v })),
    columns: [
      col.title('title', '单据', ['title'], ['docNo', 'doc_no']), col.text('applicant', '申请人', ['applicant']),
      col.badge('processType', '流程类型', 'processType', ['processType', 'pt', 'process_type']), col.money('amount', '金额', ['amountCents', 'amount']),
      col.text('projectGuess', '推断项目', ['projectGuess', 'inferred', 'project']), col.text('guessVia', '推断依据', ['guessVia'], { max: 30 }),
      col.text('decision', '判定', ['decision', 'decidedProject']), col.date('endTime', '结束时间', ['endTime', 'completedAt']),
    ],
    rowKey: r => r.docNo || r.doc_no,
    detail: { title: r => r.title || r.docNo, code: r => r.docNo || r.doc_no, sections: r => [{ type: 'kv', title: '字段', data: r }] },
    // 2026-12-07 P2：补「撤销判定」——后端 pending.restore 早已实现并登记（target:'wb'），前端原来 0 引用，
    // 判错/忽略错了在 3.0 里没法回退。
    writes: [{ key: 'pending.judge', scope: 'row', primary: true }, { key: 'pending.ignore', scope: 'row' }, { key: 'pending.restore', scope: 'row' },
      { key: 'pending.judge', scope: 'batch' }, { key: 'pending.ignore', scope: 'batch' }],
  }],
});
