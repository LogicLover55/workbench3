'use strict';
/**
 * OA 暂存报文（纯函数）：转账通知单、备用金补足、报销汇总。只"暂存到草稿箱"，绝不提交审批。
 * 字段口径沿用 2.1：转账通知 = fill.js 吃的 CSV 一行（项目,金额,摘要,款项类别,月份,日期）；
 * 备用金补足 = reserve_fill.js 的 {meta, docs}（明细按业务日期升序）；报销汇总 = 按类别的子单列表。
 * 与 2.1 的差异：幂等键改为候选 id（2.1 的 项目-金额 会让同项目同金额两条互相覆盖，审计 7.7）。
 */
const { GatewayError, centsToStr } = require('../util');

const KOUYOU = s => String(s || '').replace('枫林43MW', '枫林');

function transferFields(p) {
  if (!p.candidateId) throw new GatewayError('BAD_PAYLOAD', '转账通知缺候选 id（幂等键）');
  if (!Number.isInteger(p.amountCents) || p.amountCents <= 0) throw new GatewayError('BAD_PAYLOAD', `转账金额必须是正整数分：${p.amountCents}`);
  if (!/^\d{1,2}$/.test(String(p.month))) throw new GatewayError('BAD_PAYLOAD', `月份必须是 1-12：${p.month}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.issueDate || ''))) throw new GatewayError('BAD_PAYLOAD', `发起日期应为 YYYY-MM-DD：${p.issueDate}`);
  return {
    项目: KOUYOU(p.projectLabel), 金额: centsToStr(p.amountCents), 摘要: p.summary,
    款项类别: p.kind === '社保费' ? '社保费' : (p.kind || '其他'), 月份: String(p.month), 日期: p.issueDate,
  };
}

const O = {
  transferStage(p) {
    return { op: 'save-draft', form: '转账通知单', fields: transferFields(p), submit: false, idempotencyKey: p.candidateId };
  },
  reserveStage(p) {
    const rows = [...(p.rows || [])];
    if (!rows.length) throw new GatewayError('BAD_PAYLOAD', '备用金补足没有明细');
    for (const r of rows) if (!Number.isInteger(r.amountCents)) throw new GatewayError('BAD_PAYLOAD', `明细金额不是整数分：${r.docNo}`);
    const cmp = (a, b) => String(a.date || '').localeCompare(String(b.date || '')) || String(a.payDate || '').localeCompare(String(b.payDate || '')) || String(a.docNo || '').localeCompare(String(b.docNo || ''));
    rows.sort(cmp);
    const total = rows.reduce((s, r) => s + r.amountCents, 0);
    return {
      op: 'save-draft', form: '备用金补足', submit: false,
      main: { 项目: p.bookLabel, 期间起: p.periodFrom, 期间止: p.periodTo, 总金额: centsToStr(total) },
      rows: rows.map((r, i) => ({ 序号: i + 1, 单号: r.docNo, fdId: r.fdId, 业务日期: r.date, 人员: r.person, 付款日期: r.payDate, 金额: centsToStr(r.amountCents), 类别: r.kind, 摘要: r.summary })),
      idempotencyKey: p.batchKey,
    };
  },
  reimbStage(p) {
    const items = [...(p.items || [])];
    if (!items.length) throw new GatewayError('BAD_PAYLOAD', '报销汇总没有子单');
    const total = items.reduce((s, x) => s + x.amountCents, 0);
    return { op: 'save-draft', form: '报销汇总', submit: false, main: { 部门: p.dept, 类别: p.category, 周期: p.cycleKey, 总金额: centsToStr(total) },
      rows: items.map((x, i) => ({ 序号: i + 1, 单号: x.docNo, fdId: x.fdId || null, 金额: centsToStr(x.amountCents) })), idempotencyKey: `${p.cycleKey}|${p.dept}|${p.category}` };
  },
};

/** 回查草稿箱：同表单、同关键字段的草稿 */
function draftMatches(req, drafts) {
  const f = req.fields || req.main || {};
  return (drafts || []).filter(d => d.form === req.form && Object.entries(f).every(([k, v]) => String((d.fields || d.main || {})[k]) === String(v))
    && (!req.rows || (Array.isArray(d.rows) && d.rows.length === req.rows.length && req.rows.every((r, i) => String(d.rows[i].金额) === String(r.金额) && String(d.rows[i].单号) === String(r.单号)))));
}

module.exports = { O, transferFields, draftMatches };
