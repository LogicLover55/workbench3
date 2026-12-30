// 备用金补足：候选（单据明细，每行一张单据；勾选后按所属凭证生成批次）、批次、历史已补
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';
import { app } from '../stores/app.js';
import { fieldName, codeText } from '../lib/labels.js';

const NAMES = { vouchers: '凭证', pending: '待补足', nolink: '未关联单据', unlinked: '未关联', pendingDocs: '待补单据', skipped: '已跳过', issued: '已补', docs: '单据', skip: '跳过' };

/** 候选行：把每张凭证的 docs 展开成单据明细行（凭证字段挂在行上；id 仍是凭证候选 id，供建批次去重） */
function docRows(d) {
  const out = [];
  for (const v of findArray(d, ['items', 'pendingDocs', 'docs', 'vouchers'])) {
    const base = {
      id: v.id, candId: v.id, voucherId: v.voucherId,
      book: v.book, bookLabel: v.bookLabel,
      period: v.period, voucherNo: v.voucherNo, voucherDate: v.voucherDate,
      voucherSummary: v.summary, status: v.status, skipped: v.skipped, note: v.note,
      docCount: v.docCount,
    };
    const docs = Array.isArray(v.docs) ? v.docs : [];
    if (!docs.length) { out.push({ ...base, ...v, rowKey: String(v.id) + ':' }); continue; }
    for (const x of docs) {
      out.push({ ...base, ...x, rowKey: String(v.id) + ':' + String(x.docNo || x.fdId || '') });
    }
  }
  return out;
}

export default definePage({
  name: 'reserve',
  title: '备用金补足',
  tabs: [
    {
      key: 'candidates', label: '候选',
      load: ctx => api.reserve.candidates(ctx), rows: docRows,
      note: (d, ctx) => {
        const out = [];
        const items = findArray(d, ['items']);
        if (!items.length) {
          const ob = (d && Array.isArray(d.otherBooks)) ? d.otherBooks : [];
          if (ob.length) out.push('当前项目没有待补足候选；其他项目：' + ob.map(x => `${x.bookLabel} ${x.vouchers} 张凭证 / ${x.docs} 张单据`).join('，'));
          else if (!(d && d.counts && d.counts.pending)) out.push('当前项目没有待补足的候选单据');
        }
        if (ctx && ctx.search && items.length) out.push(`没有匹配「${ctx.search}」的单据`);
        return out.join(' ');
      },
      lead: d => { const v = (d.counts && d.counts.pendingCents) ?? d.pendingCents ?? 0; return { label: '待补足金额', value: v, money: true, tone: v ? 'warn' : 'ok' }; },
      kpis: d => Object.entries(d.counts || {}).filter(([k, v]) => typeof v === 'number' && !/cents$/i.test(k)).map(([k, v]) => ({ key: k, label: NAMES[k] || fieldName(app.labels, k), value: v })),
      columns: [
        col.text('bookLabel', '账簿', ['bookLabel', 'book']),
        col.text('period', '期间', ['period']),
        col.text('voucherNo', '凭证号', ['voucherNo']),
        col.date('voucherDate', '凭证日期', ['voucherDate']),
        col.text('person', '人员', ['person']),
        col.text('docNo', '单据', ['docNo']),
        col.text('kind', '业务类别', ['kind']),
        col.text('summary', '摘要', ['summary']),
        col.money('amountCents', '金额', ['amountCents']),
        col.date('date', '业务日期', ['date']),
        col.text('status', '状态', ['status'], { format: v => NAMES[v] || codeText(app.labels, v) || v || '--' }),
      ],
      rowKey: r => r.rowKey || r.id || r.voucherId || r.docNo,
      rowSelectable: r => r.status === 'pending',
      writes: [{ key: 'reserve.refresh', scope: 'page' }, { key: 'reserve.batch', scope: 'batch' }],
    },
    { key: 'batches', label: '批次', load: ctx => api.reserve.batches(ctx), rows: d => findArray(d), rowKey: 'id',
      detail: { title: r => '批次 ' + r.id, load: r => api.reserve.batch(r.id), sections: (r, d) => [{ type: 'kv', data: d || r, exclude: ['items'] }, { type: 'table', title: '明细', rows: (d && d.items) || [], id: 'rs.items' }] },
      // 2026-12-02：批次详情页加"执行写入 OA"——reserve.batch 只生成候选明细（本地），真正暂存到 OA 草稿箱是 reserve.run（按批次 id）
      // 2026-12-07 P2：补「作废批次」——后端 reserve.void 早已实现并登记（target:'wb'），前端原来 0 引用
      writes: [{ key: 'reserve.run', scope: 'row', label: '执行写入 OA' }, { key: 'reserve.void', scope: 'row' }] },
    { key: 'issued', label: '历史已补', load: ctx => api.reserve.issued(ctx), rows: d => findArray(d, ['forms', 'items']), lead: d => (d.empty ? { label: d.message || '', value: null } : { label: '张历史补足表', value: d.formCount }) },
  ],
});
