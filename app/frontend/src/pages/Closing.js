// 月度结转（期末）：月结办理（松岭，顺序门禁/草稿/写入/转账/终验/加锁）+ 月结检查（单项目 × 月份 × 13 项检查，点格子看明细）
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import ClosingFlow from '../components/ClosingFlow.js';
import ClosingChecks from '../components/ClosingChecks.js';

// 月结办理页首主导状态：不再把办理中/未开始的月份一律叫「未过」
function flowLead(d) {
  if (!d) return { label: '月结办理', value: '' };
  const base = ((d.label || '') + ' ' + (d.period || '')).trim();
  const ps = d.periodState || {};
  if (d.historical && d.historical.yes) return { label: base + ' · 历史月份', value: '已结转', tone: 'ok' };
  if (ps.locked) return { label: base + ' · 已月结', value: '已加锁', tone: 'ok' };
  if (ps.completed) return { label: base + ' · 已解锁', value: '待重终验', tone: 'warn' };
  if (d.verify && d.verify.ok) return { label: base + ' · 全部完成', value: '终验通过', tone: 'ok' };
  const blockers = (d.gates && d.gates.blockers) || [];
  const started = !!((d.plan && d.plan.generated) || (d.steps || []).some(s => ['draft', 'written', 'done', 'failed', 'blocked'].includes(s.status)));
  const notEnded = blockers.some(b => /期间未结束/.test(b));
  const realBad = blockers.filter(b => !/期间未结束/.test(b));
  if (started) return { label: base + ' · 办理中', value: '办理中', tone: realBad.length ? 'danger' : 'warn' };
  if (notEnded) return { label: base + ' · 未到月末', value: '未到期' };
  if (realBad.length) return { label: base + ' · 有阻断', value: '待处理', tone: 'danger' };
  return { label: base + ' · 待办理', value: '未开始' };
}

export default definePage({
  name: 'closing',
  title: '月度结转',
  tabs: [
    {
      key: 'flow', label: '月结办理', component: ClosingFlow, period: true,
      load: ctx => api.closing.flow((ctx && ctx.book) || 'proj_a', (ctx && ctx.period) || null),
      lead: d => flowLead(d),
    },
    {
      // 2026-12-22 重构：合并原 月结检查清单 / 账簿×期间 / 结转检查（执行记录已删）
      key: 'checks', label: '月结检查', component: ClosingChecks,
      load: ctx => api.v3.closingGrid({ book: (ctx && ctx.book) || 'proj_a' }),
    },
  ],
});
