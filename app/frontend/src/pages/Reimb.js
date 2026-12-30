// 报销汇总：项目 × 四类汇总单本轮状态 + 规则外项目的待汇总提醒 + OA 待办报销流程
//
// 2026-12-14 用户裁决：
//   ① 汇总单本来就是按项目建的，面板必须按项目列（原先是全公司 4 类一张表，
//      跨项目发起后「哪个项目发过」看不出来）；
//   ② 规则里只有 4 个项目，但实际还有南区示例客户F这类不常用项目有单 ——
//      单列一个页签提示，不混进一键发起。
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';

/** 项目 × 类别 拉平：一个项目 4 行 */
const flatProjects = d => (d.projects || []).flatMap(p =>
  (p.items || []).map(it => ({ ...it, dept: p.dept, projectName: p.name, verified: p.verified })));

const flatOther = d => {
  const g = (d.otherPending && d.otherPending.groups) || [];
  return g.flatMap(x => (x.docs || []).map(doc => ({ ...doc, dept: x.dept })));
};

/** 停用项目：只列名字，不铺开原因（原因在配置里） */
const offHint = d => {
  const offs = d.excludedProjects || [];
  if (!offs.length) return '';
  return '已停用：' + offs.map(p => p.dept).join('、');
};

export default definePage({
  name: 'reimb',
  title: '报销汇总',
  tabs: [
    {
      key: 'summary', label: '本轮汇总',
      load: ctx => api.reimb.summary(ctx),
      rows: flatProjects,
      lead: d => (d.cycle ? { label: '天后本轮截止（' + (d.cycle.month || '') + ' ' + (d.cycle.label || '') + ' ' + (d.cycle.from || '') + ' ~ ' + (d.cycle.to || '') + '）', value: d.daysLeft ?? null, tone: d.daysLeft != null && d.daysLeft <= 1 ? 'danger' : 'warn', hint: offHint(d) } : null),
      kpis: (d, rows) => [
        { key: 'todo', label: '本轮未发起', value: rows.filter(r => !r.done && !r.skipped).length, tone: 'warn', filter: r => !r.done && !r.skipped },
        { key: 'done', label: '已发起', value: rows.filter(r => r.done).length, tone: 'ok', filter: r => r.done },
        { key: 'other', label: '规则外待汇总', value: (d.otherPending && d.otherPending.count) || 0, tone: (d.otherPending && d.otherPending.count) ? 'warn' : 'ok' },
      ],
      columns: [
        col.text('dept', '项目', ['dept'], { max: 18 }),
        col.text('name', '类别', ['name', 'key']),
        col.text('docTitle', '汇总单', ['docTitle'], { max: 26 }),
        col.bool('done', '已发起', ['done']),
        col.bool('skipped', '无单', ['skipped']),
        col.date('at', '发起时间', ['at'], { len: 16 }),
        col.text('note', '说明', ['note', 'note2'], { max: 40 }),
      ],
      rowKey: r => (r.dept || '') + '|' + (r.key || r.name),
      writes: [{ key: 'reimb.runAll', scope: 'page' }, { key: 'reimb.mark', scope: 'row' }],
    },
    {
      // 2026-12-14：规则清单之外的、我已审批未结束的报销单（含南区示例客户F这类不常用项目）。
      // 只提示不发起 —— 这些项目没在工作台登过台账，口径（部门/账簿/科目）没核实过。
      key: 'other', label: '其他项目待汇总',
      load: ctx => api.reimb.summary(ctx),
      rows: flatOther,
      lead: (d, rows) => ({
        label: '规则外项目的待汇总报销单',
        value: rows.length,
        tone: rows.length ? 'warn' : 'ok',
        hint: d.otherPending && d.otherPending.ok === false ? '读取 OA 快照失败：' + d.otherPending.error : '',
      }),
      columns: [
        col.text('dept', '项目', ['dept'], { max: 24 }),
        col.text('docNo', '单据号', ['docNo']),
        col.money('amountCents', '金额', ['amountCents']),
        col.text('person', '报销人', ['person']),
        col.date('date', '日期', ['date']),
        col.text('title', '标题', ['title'], { max: 46 }),
      ],
      rowKey: r => r.docNo || r.fdId,
    },
    {
      key: 'todo', label: 'OA 待办报销',
      load: ctx => api.reimb.todo(ctx), rows: d => findArray(d),
      lead: (d, rows) => ({ label: '条待办报销流程', value: rows.length, hint: d.fetchedAt ? '抓取于 ' + d.fetchedAt : '' }),
      columns: [col.title('title', '流程', ['title', 'docTitle'], ['docNo', 'fdId']), col.text('handler', '经办', ['handler', 'applicant']), col.money('amountCents', '金额', ['amountCents']), col.date('date', '日期', ['date', 'at'])],
      rowKey: r => r.fdId || r.docNo,
    },
  ],
});
