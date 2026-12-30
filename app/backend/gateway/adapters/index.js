'use strict';
/**
 * 外部系统适配器。接口：
 *   send(request, ctx)  → 响应（抛 AdapterError 表示失败；kind=rejected/not_sent 才算"确定没写入"）
 *   readback(query, ctx) → 回读结果（null = 确认不存在；抛错 = 回读失败）
 * 本阶段只实现 dry-run 适配器与 mock 适配器；真实适配器只有接口与 TODO（并行期禁止连接 NCC/易税/OA）。
 */
const { AdapterError, GatewayError, centsToStr } = require('../util');
const N = require('../builders/ncc');

/** dry-run：永不发送、永不回读外部系统 */
function createDryRunAdapter(target) {
  return {
    kind: 'dry-run', target,
    async send() { throw new GatewayError('EXTERNAL_DENIED', `dry-run 适配器不发送任何请求（${target}）`); },
    async readback() { throw new GatewayError('EXTERNAL_DENIED', `dry-run 适配器不回读外部系统（${target}）`); },
  };
}

/** 真实适配器：只保留接口与 TODO（切换前实测清单见 reports/P5_实施说明） */
function createRealAdapter(target) {
  const todo = {
    ncc: 'TODO(切换前)：NCC insert.do/delete.do 经会话 client（加密报文）；回读用 gl/voucher/query + 卡片；会话 freshMs=1h（F-037）；F-008 corp_pk / F-041 凭证类别竹溪/枫林实测后接入',
    yishui: 'TODO(切换前)：易税 /invoice/* 统一一种 Token 方式（F-150 实测后定：CDP 取 Admin-Token 后 Node 直连 vs 页面内 fetch）；上传图片 MIME（F-149）实测后接入',
    oa: 'TODO(切换前)：OA 草稿箱暂存经浏览器页面（F-355：Node 直连详情页会 ECONNRESET，按接口区分）；回读草稿箱列表',
  }[target];
  const nope = () => { throw new GatewayError('NOT_IMPLEMENTED', `真实 ${target} 适配器未实现（并行期禁止连接外部系统）：${todo}`); };
  return { kind: 'real', target, todo, send: async () => nope(), readback: async () => nope() };
}

/**
 * mock：内存里的 NCC / 易税 / OA，带故障注入。
 * faults: [{ match(request|query, phase) → bool, type, times }]
 *   type: 'timeout'（挂起直到网关超时）| 'empty'（空响应）| 'reject'（明确拒绝）| 'applyThenTimeout'（已生效但超时）
 *        | 'applyThenEmpty' | 'applyWrong'（生效但字段不对）| 'readbackError' | 'notSent'
 */
function createMockAdapter(target, init = {}) {
  const state = {
    vouchers: new Map(), seq: 1, nums: new Map(),
    rows: new Map(Object.entries(init.rows || {}).map(([k, v]) => [String(k), { ...v }])),
    pool: [...(init.pool || [])], drafts: [...(init.drafts || [])],
  };
  for (const v of init.vouchers || []) state.vouchers.set(v.pk_voucher, v);
  const faults = [...(init.faults || [])];
  const calls = [];
  const hang = () => new Promise(() => {});
  const takeFault = (obj, phase) => {
    const i = faults.findIndex(f => (!f.phase || f.phase === phase) && (!f.match || f.match(obj)) && (f.times == null || f.times > 0));
    if (i < 0) return null;
    const f = faults[i]; if (f.times != null) f.times--; return f;
  };

  function applyNcc(req, wrong) {
    if (/insert\.do$/.test(req.path)) {
      const b = req.body; const book = b.pk_accountingbook.value; const per = b.period.value;
      const k = `${book}|${b.period.display}`; const num = (state.nums.get(k) || 0) + 1; state.nums.set(k, num);
      const pk = `MOCKPK${String(state.seq++).padStart(6, '0')}`;
      const v = { pk_voucher: pk, bookPk: book, period: per, ym: b.period.display, num: String(num), totalDebit: wrong ? centsToStr(N.toCents(b.totaldebit.value) + 1) : b.totaldebit.value, totalCredit: b.totalcredit.value,
        explanation: b.explanation.value, details: b.mdetails.map(m => ({ direction: m.direction, amount: m.amount, pk_accasoa: m.pk_accasoa, explanation: m.explanation })) };
      state.vouchers.set(pk, v);
      return { data: { voucher: { head: { pk_voucher: { value: pk }, num: { value: String(num) }, period: { value: per }, totaldebit: { value: v.totalDebit } }, details: v.details } } };
    }
    if (/delete\.do$/.test(req.path)) { state.vouchers.delete(req.body.pk_voucher); return { success: true }; }
    throw new AdapterError('rejected', `mock NCC 不认识 ${req.path}`);
  }
  function applyYishui(req, wrong) {
    const id = String(Array.isArray(req.body) ? req.body[0] : ((req.body.params && req.body.params.Ids && req.body.params.Ids[0]) || (req.body.data && req.body.data[0]) || (req.body.invoiceIds && req.body.invoiceIds[0]) || ''));
    const r = state.rows.get(id);
    if (/imgsocr$/.test(req.path)) { const f = req.body.files[0]; const inv = { invNo: (init.ocr && init.ocr[f.sha256]) || `OCR${f.sha256.slice(0, 8)}`, fileHash: f.sha256 }; state.pool.push(inv); return { code: 200, saved: true, savedIds: [inv.invNo], invoices: [inv] }; }
    if (!r) throw new AdapterError('rejected', `mock 易税查无明细行 ${id}`);
    if (/bookKeep$/.test(req.path)) { if (r.deductionCents == null) throw new AdapterError('rejected', '请先计算抵扣额'); Object.assign(r, { operateStatus: '10', bookPeriod: req.body.bookPeriod, bookNo: wrong ? String(Number(req.body.bookNo) + 1) : req.body.bookNo, costType: req.body.costType }); }
    else if (/collect\/false$/.test(req.path)) { if (!wrong) r.operateStatus = '05'; }
    else if (/deduction$/.test(req.path)) { r.deductionCents = wrong ? 1 : (req.body.selectType === '1' ? r.taxCents : 0); }
    else if (/invoice4submit\/cancel$/.test(req.path)) Object.assign(r, { operateStatus: '05', costType: null, bookPeriod: null, bookNo: null, deductionCents: null });
    else if (/acceptance\/cancel$/.test(req.path)) r.operateStatus = '10';
    else if (/acceptance\/accept$/.test(req.path)) r.operateStatus = '15';
    else throw new AdapterError('rejected', `mock 易税不认识 ${req.path}`);
    return { code: 200, msg: '操作成功' };
  }
  function applyOa(req, wrong) {
    const fdId = `MOCKFD${String(state.seq++).padStart(6, '0')}`;
    const b = req.body;
    const d = { fdId, form: b.form, fields: b.fields ? { ...b.fields } : undefined, main: b.main ? { ...b.main } : undefined, rows: b.rows ? b.rows.map(r => ({ ...r })) : undefined };
    if (wrong && d.fields) d.fields.金额 = '0.01';
    state.drafts.push(d);
    return { ok: true, fdId };
  }
  const apply = (req, wrong) => (target === 'ncc' ? applyNcc(req, wrong) : target === 'yishui' ? applyYishui(req, wrong) : applyOa(req, wrong));

  return {
    kind: 'mock', target, state, calls, faults,
    async send(req) {
      calls.push({ phase: 'send', req: JSON.parse(JSON.stringify(req)) });
      const f = takeFault(req, 'send');
      if (f) {
        if (f.type === 'timeout') return hang();
        if (f.type === 'empty') return target === 'ncc' ? { __err: '响应为空' } : null;
        if (f.type === 'reject') throw new AdapterError('rejected', f.message || '外部系统拒绝');
        if (f.type === 'notSent') throw new AdapterError('not_sent', '连接被拒绝（请求未发出）');
        if (f.type === 'applyThenTimeout') { apply(req, false); return hang(); }
        if (f.type === 'applyThenEmpty') { apply(req, false); return target === 'ncc' ? { __err: '响应为空' } : null; }
        if (f.type === 'applyWrong') return apply(req, true);
        if (f.type === 'throw') throw new Error(f.message || '未知异常');
      }
      return apply(req, false);
    },
    async readback(q) {
      calls.push({ phase: 'readback', q });
      const f = takeFault(q, 'readback');
      if (f && f.type === 'readbackError') throw new AdapterError('network', '回读失败');
      if (f && f.type === 'timeout') return hang();
      if (q.kind === 'voucherByPk') return state.vouchers.get(q.pk) || null;
      if (q.kind === 'voucherSearch') return [...state.vouchers.values()].filter(v => v.bookPk === q.bookPk && v.ym === q.period && v.explanation === q.explanation && N.toCents(v.totalDebit) === q.totalDebitCents);
      if (q.kind === 'invoiceRow') { const r = state.rows.get(String(q.ysInvoiceId)); return r ? { ...r } : null; }
      if (q.kind === 'poolByHash') return state.pool.filter(x => x.fileHash === q.fileHash || (q.invNo && x.invNo === q.invNo));
      if (q.kind === 'drafts') return state.drafts.filter(d => d.form === q.form).map(d => JSON.parse(JSON.stringify(d)));
      throw new AdapterError('network', `mock 不支持回读 ${q.kind}`);
    },
  };
}

/**
 * 2026-12-02 真实适配器组装：NCC/易税基于 P6 切换前实测验证过的协议；OA 基于 vendor 化的
 * tool-a/fill.js（浏览器自动化暂存，2.1 一直在用的方式）。cfg 用于 OA 适配器定位 vendor 目录
 * （path.join(cfg.root, 'vendor', 'tool-a')）与本机 node.exe。
 * 这不是 createDefaultAdapters 的替代默认值——必须显式调用才会使用，默认仍然是 dry-run
 * （liveAllowed() 的双重保险：配置开启 + 显式传入非 dry-run 适配器，两者都满足才会真正发请求）。
 */
function createRealAdapters(cfg) {
  const { createNccRealAdapter } = require('./ncc_real');
  const { createYishuiRealAdapter } = require('./yishui_real');
  const { createOaRealAdapter } = require('./oa_real');
  return { ncc: createNccRealAdapter(), yishui: createYishuiRealAdapter(), oa: createOaRealAdapter(cfg) };
}

const createDefaultAdapters = () => ({ ncc: createDryRunAdapter('ncc'), yishui: createDryRunAdapter('yishui'), oa: createDryRunAdapter('oa') });

module.exports = { createDryRunAdapter, createRealAdapter, createMockAdapter, createDefaultAdapters, createRealAdapters };
