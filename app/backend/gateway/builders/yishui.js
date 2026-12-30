'use strict';
/**
 * 易税写报文（纯函数）。路径与字段沿用 2.1 已实测口径（yishuiActionService.js / yishui_upload.mjs），
 * 只修两处：采集 billdate 用上海本地时间（审计 7.8）；抵扣 selectType 只认 D2 可抵扣票种 + 税额>0。
 */
const { shIso } = require('../util');

const SUBMITTED = ['10', '15', '20'];               // D3：yishui-status.json#submitted 唯一来源（调用方传入 cfg 覆盖）
const collectedOf = cfg => require('../../domain/rules/labels').yishuiStatuses('collected', cfg.rules);
const LOCKED = ['18', '19', '20', '25'];             // 认证中/已认证/已转出：证书状态动不了，绝不碰

const submittedOf = cfg => ((cfg && cfg.rules && cfg.rules.yishuiStatus && cfg.rules.yishuiStatus.submitted) || SUBMITTED).map(String);
const deductibleOf = cfg => (cfg && cfg.rules && cfg.rules.deduction && cfg.rules.deduction.deductibleTypes) || [];
const preferNonOf = cfg => (cfg && cfg.rules && cfg.rules.deduction && cfg.rules.deduction.preferNonDeductibleTypes) || [];
const isPreferNon = (cfg, invType) => preferNonOf(cfg).map(String).includes(String(invType || ''));
const isSpecial = (cfg, invType, taxCents) => deductibleOf(cfg).includes(String(invType || '')) && Number(taxCents || 0) > 0;
/** 抵扣 selectType：报文显式指定（90 回退重试时传 '1'）优先；否则按票种+税额判定 */
const selectTypeOf = (cfg, p) => {
  if (p && (p.selectType === '1' || p.selectType === '0')) return p.selectType;
  return isSpecial(cfg, p && p.invType, p && p.taxCents) ? '1' : '0';
};

const req = (method, path, body, extra) => ({ method, path, body, ...(extra || {}) });

const Y = {
  bookKeep(p, cfg) {
    const body = { bookPeriod: p.bookPeriod, costType: String(p.costType), bookNo: String(p.bookNo), bookNum: 1, params: { Ids: [String(p.ysInvoiceId)] } };
    // 勾选票税额>0 必须带进项税额费用类型；90 类回退按可抵扣算且易税已给出正抵扣额时同样要带
    if (isSpecial(cfg, p.invType, p.taxCents) || (isPreferNon(cfg, p.invType) && Number(p.deductedCents || 0) > 0)) body.costId = '277';
    return req('POST', '/invoice/invoice4submit/bookKeep', body);
  },
  collect(p, cfg, now) {
    return req('PUT', '/invoice/invoice/collect/false', { hasContract: 0, contractId: null, proId: p.proId, deptId: p.deptId, params: { Ids: [String(p.ysInvoiceId)] }, billdate: shIso(now) }, { volatile: ['body.billdate'] });
  },
  deduction(p, cfg) {
    const id = String(p.ysInvoiceId);
    const st = selectTypeOf(cfg, p);
    const body = st === '1'
      ? { selectType: '1', certificationType: '1', deductionRate: '1', deductionAmount: null, deductionRemark: null, data: [id] }
      : { selectType: '0', data: [id] };
    return req('POST', '/invoice/invoice4submit/deduction', body);
  },
  cancelSubmit: p => req('POST', '/invoice/invoice4submit/cancel', [String(p.ysInvoiceId)]),
  acceptCancel: p => req('POST', '/invoice/acceptance/cancel', [String(p.ysInvoiceId)]),
  acceptAccept: p => req('POST', '/invoice/acceptance/accept', { invoiceIds: [String(p.ysInvoiceId)] }),
  /** 上传入池：OCR 上传 → 轮询 → 取结果 → 保存（多请求在同一页面会话内完成，网关视为一次写） */
  upload(p) {
    return req('POST', '/prod-api/invoice/identify/imgsocr', { files: [{ name: p.uploadName, type: p.mime, bytes: p.size, sha256: p.fileHash }], cacheName: p.cacheName }, {
      followUps: [
        { method: 'GET', path: '/prod-api/invoice/identify/getcacheimg?cacheName=' + p.cacheName, note: '轮询识别完成（≤60s）' },
        { method: 'GET', path: '/prod-api/invoice/identify/getcacheimginvoicelist?cacheName=' + p.cacheName, note: '取识别结果' },
        { method: 'POST', path: '/prod-api/invoice/identify/saveAllCacheImgReturnIds', body: { cacheName: p.cacheName, mapList: '<识别结果原样回传>' }, note: '保存入池（重复保存 200+haveError 视为已在池）' },
      ],
    });
  },
};

/** 写前快照（回读一行的规范化）：补偿要用它恢复 */
const snap = row => (row ? { ysInvoiceId: row.ysInvoiceId == null ? null : String(row.ysInvoiceId), invNo: row.invNo || null, operateStatus: row.operateStatus == null ? null : String(row.operateStatus), bookPeriod: row.bookPeriod || null, bookNo: row.bookNo == null ? null : String(row.bookNo).trim(), costType: row.costType == null ? null : String(row.costType), deductionCents: row.deductionCents == null ? null : row.deductionCents } : null);

/**
 * 重新回写 / 费用类型纠正 的步骤计划：从当前快照走到目标（2.1 rewriteVoucher 同顺序）
 *   ① 15 → 取消验收 ② 10/15 → 取消提交（清空费用类型/期间/号/抵扣额）③ 补算抵扣额 ④ bookKeep 目标 ⑤ 原 15 → 恢复验收
 */
function planToward(cur, goal, cfg, inv) {
  const S = submittedOf(cfg);
  const steps = [];
  const st = String(cur.operateStatus || '');
  if (LOCKED.includes(st)) return { blocked: `易税状态 ${st} 已认证/认证中/已转出，不能自动改（需到易税人工处理）`, steps };
  // 2026-12-15（用户第 4 条）：目标字段（费用类型/期间/号）已全部到位、只差验收（10）→ 只做「验收」一步，
  //   不再取消提交→补算→重提。之前在这里一律走取消提交，白白重提一次（覆盖为原值）。
  if (st === '10' && goal.operateStatus === '15'
    && String(cur.costType || '') === String(goal.costType)
    && String(cur.bookPeriod || '') === String(goal.bookPeriod)
    && String(cur.bookNo || '').trim() === String(goal.bookNo)) {
    steps.push({ op: 'acceptAccept', label: '验收（10→15）', expect: r => r && String(r.operateStatus) === '15' });
    return { blocked: null, steps: steps.map(s => ({ ...s, invType: inv.invType, taxCents: inv.taxCents })) };
  }
  if (st === '15') steps.push({ op: 'acceptCancel', label: '取消验收（15→10）', expect: r => r && r.operateStatus !== '15' });
  if (st === '15' || st === '10') steps.push({ op: 'cancelSubmit', label: '取消提交（→05，会清空费用类型/期间/号/抵扣额）', expect: r => r && !S.includes(String(r.operateStatus)) });
  steps.push({ op: 'deduction', label: '补算抵扣额（取消提交后为空）', expect: r => r && r.deductionCents != null, onlyIfEmpty: true });
  steps.push({ op: 'bookKeep', label: `提交科目 → 费用类型 ${goal.costType}（期间 ${goal.bookPeriod} 第 ${goal.bookNo} 号）`, args: { bookPeriod: goal.bookPeriod, bookNo: goal.bookNo, costType: goal.costType },
    expect: r => r && String(r.costType || '') === String(goal.costType) && String(r.bookPeriod || '') === String(goal.bookPeriod) && String(r.bookNo || '').trim() === String(goal.bookNo) });
  if (goal.operateStatus === '15') steps.push({ op: 'acceptAccept', label: '恢复验收（→15）', expect: r => r && String(r.operateStatus) === '15' });
  return { blocked: null, steps: steps.map(s => ({ ...s, invType: inv.invType, taxCents: inv.taxCents })) };
}

/** 补偿计划：从中途状态退回写入前快照（原值：费用类型/期间/号/验收状态） */
function compensationPlan(current, original, cfg, inv) {
  const S = submittedOf(cfg);
  const o = snap(original); const c = snap(current);
  if (!o || !c) return { blocked: '缺少写前快照或当前回读，无法自动补偿', steps: [] };
  const same = String(c.operateStatus) === String(o.operateStatus) && (c.costType || null) === (o.costType || null) && (c.bookPeriod || null) === (o.bookPeriod || null) && (c.bookNo || null) === (o.bookNo || null);
  if (same) return { blocked: null, steps: [], already: true };
  if (!S.includes(String(o.operateStatus))) {
    // 原来就是未提交（05）：只需把已提交的撤回
    const steps = [];
    if (String(c.operateStatus) === '15') steps.push({ op: 'acceptCancel', label: '补偿：取消验收', expect: r => r && r.operateStatus !== '15' });
    if (S.includes(String(c.operateStatus))) steps.push({ op: 'cancelSubmit', label: '补偿：取消提交（退回 05）', expect: r => r && !S.includes(String(r.operateStatus)) });
    return { blocked: null, steps: steps.map(s => ({ ...s, invType: inv.invType, taxCents: inv.taxCents })) };
  }
  if (!o.costType || !o.bookPeriod || !o.bookNo) return { blocked: '写前快照缺费用类型/期间/号，无法自动恢复', steps: [] };
  const p = planToward(c, { costType: o.costType, bookPeriod: o.bookPeriod, bookNo: o.bookNo, operateStatus: o.operateStatus }, cfg, inv);
  return { blocked: p.blocked, steps: p.steps.map(s => ({ ...s, label: '补偿：' + s.label })) };
}

module.exports = { Y, snap, planToward, compensationPlan, isSpecial, isPreferNon, selectTypeOf, submittedOf, SUBMITTED, collectedOf, LOCKED };
