// 总览：默认「今日简报」（2026-12-07 新增，把各页待办聚成一条行动队列）
//  + 三栏待办（按规则口径分类，讲"为什么"）+ 待办清单
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray, pick } from '../lib/pick.js';
import { col, statusKpis, SUMMARY_MAP } from './_cols.js';
import { docDetail } from './_detail.js';
import { app, label, flagsOf } from '../stores/app.js';
import { isTerminalStatus } from '../lib/steps.js';
import { dateText } from '../lib/format.js';
import TodoBoard from '../components/TodoBoard.js';
import DailyBrief from '../components/DailyBrief.js';
import { statusFacetKpis, processTypeChips, pendingOf } from './_facets.js';

const colOf = (d, k) => ((d.columns || []).find(c => c.key === k) || { items: [] }).items;
const sum = list => list.reduce((s, x) => s + (Number(x.count) || 0), 0);

/* 2026-12-26 用户选定 A+C 方案：
 *   C：单据列两行（主标题 + 副行 单号 · 申请人 · 日期），标记/卡在不再单占列、有值才在副行挂小标签；删掉 对方单位/申请人/日期 等独立列。
 *   A：金额列右对齐 + 表头同向 + 等宽数字（tabular-nums）、固定列宽并右侧留白/淡竖线分隔，进度列从竖线后开始（样式见 base.css .wb-col-*）。
 *   2026-12-25：删掉「处理」列（与状态重复）。列序：单据 | 金额 | 进度 | 状态（+ OA 页按可打印类型追加「操作/打印」）。 */
const docSubParts = r => {
  const base = [];
  const no = pick(r, 'docNo', 'doc_no'); if (no) base.push({ text: String(no), cls: 'wb-docsub__mono' });
  const who = pick(r, 'applicant'); if (who) base.push({ text: String(who) });
  const dt = dateText(pick(r, 'completedAt', 'completed_at', 'businessDate', 'business_date'), 10, '');
  if (dt) base.push({ text: dt });
  for (const f of (flagsOf(r) || [])) {
    const l = label('flag', f) || {};
    if (l.blocking) base.push({ text: l.label || f, cls: 'wb-docsub__tag', tone: l.severity === 'danger' ? 'danger' : 'warn' });
  }
  if (r && r.reasonLabel) base.push({ text: String(r.reasonLabel), cls: 'wb-docsub__tag', tone: 'warn' });
  const out = [];
  base.forEach((it, i) => { if (i) out.push({ sep: true }); out.push(it); });
  return out;
};

export const DOC_COLS = [
  { ...col.title('title', '单据', ['title'], null, { max: 120 }), sub: docSubParts, cls: 'wb-col-doc' },
  col.money('amountCents', '金额', ['amountCents', 'amount_cents'], { cls: 'wb-col-amt' }),
  { ...col.steps(), cls: 'wb-col-steps' },
  { ...col.badge('status', '状态', 'status', ['status', 'processing_status'], { labelOf: r => r.statusLabel || null }), cls: 'wb-col-status' },
];

export const docChips = (d, rows) => {
  const types = [...new Set(rows.map(r => r.processType || r.process_type).filter(Boolean))];
  return [
    ...types.map(t => ({ key: 'pt:' + t, label: label('processType', t).label, count: rows.filter(r => (r.processType || r.process_type) === t).length, filter: r => (r.processType || r.process_type) === t })),
    { key: 'blocked', label: '仅看阻断', filter: r => !isTerminalStatus(r.status || r.processing_status, (app.labels && app.labels.status) || {}) && (flagsOf(r).some(f => label('flag', f).blocking) || (r.status || r.processing_status) === 'exception') },
  ];
};

export default definePage({
  name: 'index',
  title: '总览',
  // 2026-12-17：总览不显示日期选择，默认按当前项目全部期间（三栏待办与待办清单均不按期间过滤）
  period: false,
  tabs: [
    {
      // 今日简报：一屏看清「数据新不新 + 今天该动哪几件事」，点一下直达对应页面。
      // 不带期间：它聚合的是当前待办，不是某个月的单据。
      key: 'brief', label: '今日简报', component: DailyBrief, period: false,
      load: () => api.v3.dailyBrief(),
    },
    {
      key: 'board', label: '三栏待办', component: TodoBoard,
      load: ctx => api.v3.todoBoard(ctx),
      lead: d => { const n = sum(colOf(d, 'decide')); return { label: '项需要你决定', value: n, tone: n ? 'danger' : 'ok' }; },
      kpis: d => [
        { key: 'wait', label: '等数据', value: sum(colOf(d, 'wait')), tone: 'warn' },
        ...colOf(d, 'auto').map(x => ({ key: x.key, label: x.label, value: x.count, tone: x.grey ? 'muted' : 'ok' })),
      ],
    },
    {
      key: 'todos', label: '待办清单', paged: true,
      load: (ctx, pg) => api.v3.list('todos', ctx, pg),
      lead: d => ({ label: '单待处理', value: pendingOf(d), tone: 'warn' }),
      kpis: d => statusFacetKpis(d),
      chips: d => processTypeChips(d),
      columns: DOC_COLS, rowKey: 'oaId', detail: docDetail,
      // 2026-12-15：与 OA/凭证页同口径——勾选后显示「已选 N 条，单据合计 X 元」
      sumOf: r => pick(r, 'amountCents', 'amount_cents'),
      sumLabel: '单据合计金额',
      writes: [{ key: 'vouchers.generate', scope: 'batch' }, { key: 'vouchers.writeback', scope: 'batch' }, { key: 'oa.needInvoice', scope: 'row' }, { key: 'vouchers.generate', scope: 'row', primary: true }],
    },
  ],
});
