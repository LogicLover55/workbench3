// 待发转账：单据驱动的主视图（点单据展开看明细，勾选发起）+ 待处理单据（原「我的沟通」改名）。
// 2026-12-06 用户裁决：候选/批次/待判单据/发起批次 4 个旧 tab 不再展示；发起批次的交互
// （单据展开/勾选/发起日期/生成凭证）本身作为模块唯一主视图保留，不再叫"发起批次"。
// 注意：UI 不展示不等于后端功能被删——待判单据的行级处置接口（transfer.docs.decide）、
// 候选/批次相关的只读查询和写接口仍然存在，只是这次不在界面上暴露入口。
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';
import TransferDocBatch from '../components/TransferDocBatch.js';

export default definePage({
  name: 'transfer',
  title: '待发转账',
  tabs: [
    {
      // 2026-12-06：单据驱动的主视图——按单据而不是候选行展示，点单据展开看这张单据内部
      // 拆给各个项目的明细（如一张社保分流表同时含松岭/梅园/枫林/竹溪），勾选后发起。
      // 交互完全由 TransferDocBatch.js 自定义组件承载（照抄 EntrustPay.js 的交互模式）。
      key: 'docs', label: '待发转账',
      load: () => api.transfer.docs(), component: TransferDocBatch,
    },
    {
      // 原「我的沟通」改名为「待处理单据」：只接通数据管道，原样展示「我的沟通→我参与」，
      // 不做项目归类、不生成候选。
      key: 'comm', label: '待处理单据',
      load: () => api.transfer.comm(), rows: d => findArray(d),
      lead: d => ({ label: '窗口内沟通', value: (d.counts && d.counts.total) || 0, tone: (d.counts && d.counts.total) ? 'ok' : 'warn' }),
      kpis: d => {
        const items = (d && d.items) || [];
        const g = {};
        items.forEach(x => { const k = x.category || '（无分类）'; g[k] = (g[k] || 0) + 1; });
        return Object.entries(g).map(([k, v]) => ({ key: 'cat:' + k, label: k, value: v, filter: r => (r.category || '（无分类）') === k }));
      },
      columns: [col.date('createTime', '日期', ['createTime']), col.text('docNumber', '沟通单号', ['docNumber']),
        col.title('docSubject', '标题', ['docSubject'], null, { max: 60 }), col.text('category', '类型', ['category']),
        col.text('creator', '发起人', ['creator']), col.text('status', '状态', ['status']),
        col.text('replyCount', '回复', ['replyCount'])],
      rowKey: 'fdId',
      countText: d => {
        const c = (d && d.counts) || {};
        const since = d && d.since ? `窗口 ${d.since} 起` : '全量';
        const all = c.totalAll != null ? `（全量 ${c.totalAll} 条）` : '';
        return `${since}：${c.total || 0} 条${all}`;
      },
      writes: [{ key: 'transfer.comm', scope: 'page' }],
    },
  ],
});
