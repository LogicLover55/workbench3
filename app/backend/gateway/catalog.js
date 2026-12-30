'use strict';
/**
 * 外部写动作目录：每个动作 = 校验 → 组包 → 写前回读决策 → 响应解析 → 写后独立回读校验 → 补偿建议。
 * 全部纯函数；网关（index.js）负责状态机、租约、节流、超时与落 outbox。
 */
const { GatewayError, centsToStr } = require('./util');
const N = require('./builders/ncc');
const YB = require('./builders/yishui');
const OB = require('./builders/oa');

const { Y, snap, isSpecial, selectTypeOf, submittedOf, collectedOf, LOCKED } = YB;
const must = (cond, msg) => { if (!cond) throw new GatewayError('BAD_PAYLOAD', msg); };
const ysKeys = p => { must(p && p.ysInvoiceId != null && String(p.ysInvoiceId) !== '', '缺易税明细行 ID（ysInvoiceId），不能安全写'); must(p.invNo, '缺票号'); must(p.proId, '缺易税项目 proId'); };
const rowQuery = p => ({ kind: 'invoiceRow', proId: String(p.proId), invNo: String(p.invNo), ysInvoiceId: String(p.ysInvoiceId) });
const okResp = r => {
  if (r == null || r === '' || (typeof r === 'object' && !Array.isArray(r) && !Object.keys(r).length)) return { empty: true };
  if (r && r.__err) return { empty: true, note: String(r.__err) };            // 客户端层错误（空响应/解密失败）：结果未知
  if (r && r.error) return { rejected: String(r.error.message || JSON.stringify(r.error)).slice(0, 300) };
  if (r && r.code != null && ![0, 200, '0', '200'].includes(r.code)) return { rejected: String(r.msg || r.code) };
  return { ok: true, result: r };
};
const T = 'write'; const STEP = 'step';
// bookKeep（回写期间/凭证号）是幂等更新，不受采集的异步落账限制：单列一档，
// 2026-12-09 用 11 期 83 号凭证实测 6 档（1000→0ms）全部通过，取 200ms 落地。
const BK = 'bookkeep';
// deduction（算抵扣额）同样幂等（已有抵扣额即 noop）：2026-12-09 实测 15 张/200ms 连发全过，
// 单列一档。collect 的 4000ms 是异步落账限制（连采第二张必失败），不随之放宽。
const DN = 'deduction';
// accept（验收 10→15）：2026-12-16 用户拍板单列一档（原走主档 4000ms，与 bookKeep 链式时一行要等 8s）。
// 仍保留「紧跟 collect 等主时钟操作后等满主间隔」的保护（同 bookKeep/deduction 分支），不更新主时钟。
const AC = 'accept';

function bookOf(cfg, key) { return (cfg.books.books || []).find(b => b.key === key) || null; }
function wbBookByProId(cfg, proId) { return (cfg.books.books || []).find(b => String((b.yishui || {}).proId) === String(proId)) || null; }

const ACTIONS = {};
const def = d => { ACTIONS[`${d.target}:${d.action}`] = d; return d; };

/* ============================ NCC ============================ */
def({
  target: 'ncc', action: 'voucher.insert', label: 'NCC 凭证写入（insert.do）', objectType: 'voucher_draft',
  objectId: p => p.spec && p.spec.voucher && p.spec.voucher.id,
  lock: p => `draft:${p.spec.voucher.id}`,
  validate(p) { const b = []; if (!p || !p.spec) b.push('缺 spec'); else b.push(...N.checkSpec(p.spec)); return { blockers: b, warnings: [] }; },
  build: (p, env) => ({ method: 'POST', path: '/nccloud/gl/voucher/insert.do', busiaction: env.nccCtx.busiactionSave, body: N.buildInsertBody(p.spec, env.nccCtx) }),
  preRead: p => ({ kind: 'voucherSearch', bookPk: p.spec.book.pk, period: p.spec.date.slice(0, 7), explanation: p.spec.voucher.summary, totalDebitCents: p.spec.voucher.rows.reduce((s, r) => s + (r.debitCents || 0), 0) }),
  preDecide(p, rb) {
    const list = Array.isArray(rb) ? rb : [];
    if (list.length) return { decision: 'block', reason: `写前回查：NCC 同期间已有 ${list.length} 张同摘要同金额凭证（${list.map(v => `${v.period}期${v.num}号`).join('、')}），疑似已写入，转人工核对（不重复建凭证）` };
    return { decision: 'proceed' };
  },
  parse(r) {
    const o = okResp(r); if (!o.ok) return o;
    const head = r.data && r.data.voucher && r.data.voucher.head;
    if (!head) return { empty: true, note: '响应无凭证对象' };
    // 2026-12-09：写响应自带 details（NCC 网格数组，18 行就是 18 条）。回读 voucherQuery.do 默认不返明细，
    // 分录行数只能拿这里核对（与 2.1 insert.js 同口径），否则每张多行凭证都被误判"行数 18 vs 0"。
    const det = (r.data.voucher && r.data.voucher.details) || [];
    return { ok: true, result: { pk: head.pk_voucher && head.pk_voucher.value, num: head.num && head.num.value, period: head.period && head.period.value, totalDebit: head.totaldebit && head.totaldebit.value, detailCount: Array.isArray(det) ? det.length : 0 } };
  },
  verifyQuery: (p, res) => ({ kind: 'voucherByPk', bookPk: p.spec.book.pk, pk: res.pk }),
  verify: (p, res, rb) => N.verifyVoucher(p.spec, rb, res.pk, { detailCount: res && res.detailCount }),
  /** write_unknown 回读确认：没有 pk，只能按期间+摘要+金额找，再逐字段核对 */
  resolveQuery: (p, res) => (res && res.pk ? { kind: 'voucherByPk', bookPk: p.spec.book.pk, pk: res.pk } : ACTIONS['ncc:voucher.insert'].preRead(p)),
  resolve(p, res, rb) {
    const list = rb == null ? [] : (Array.isArray(rb) ? rb : [rb]);
    const hits = list.filter(v => N.verifyVoucher(p.spec, v).ok);
    if (hits.length === 1) return { state: 'written', result: { pk: hits[0].pk_voucher, num: hits[0].num, period: hits[0].period }, readback: hits[0] };
    if (!list.length) return { state: 'absent' };
    return { state: 'ambiguous', note: `回查到 ${list.length} 张候选、逐字段一致 ${hits.length} 张，需人工判断` };
  },
  advice: (p, res, vr) => [`NCC 返回已保存（${res && res.period}期${res && res.num}号 pk=${res && res.pk}），但回读与报文不一致：${(vr.diffs || []).map(d => `${d.field} 期望 ${d.expect} 实际 ${d.actual}`).join('；')}`,
    '处理：到 NCC 打开该凭证人工核对；确认要撤回时提交 ncc.voucher.delete（删除会使后续凭证重排，需人工确认）；本地不会自动重写'],
  describeVerify: () => '写前按 期间+摘要+借方合计 回查 NCC（有则阻断）；写后按返回 pk 回读，逐字段核对 期间/凭证号/借贷合计/摘要/分录方向/金额（整数分）/科目 PK',
  throttle: 'none', timeoutKey: 'ncc',
});

def({
  target: 'ncc', action: 'voucher.delete', label: 'NCC 凭证删除（高危：后续凭证重排）', objectType: 'ncc_voucher', danger: true,
  objectId: p => p.pkVoucher, lock: p => `voucher:${p.pkVoucher}`,
  validate(p) {
    const b = [];
    if (!p || !p.pkVoucher) b.push('缺 pk_voucher');
    if (!p || !p.bookPk) b.push('缺账簿 PK');
    if (!p || !/^\d{4}-\d{2}$/.test(String(p.period || ''))) b.push('期间应为 YYYY-MM');
    if (!p || !Number.isInteger(p.expect && p.expect.totalDebitCents)) b.push('缺删除前核对用的借方合计（整数分）');
    return { blockers: b, warnings: ['删除 NCC 凭证会导致同期间后续凭证重排，必须人工确认；真实接口路径待切换前实测'] };
  },
  build: p => ({ method: 'POST', path: '/nccloud/gl/voucher/delete.do', pathVerified: false, body: N.buildDeleteBody({ bookPk: p.bookPk, pkVoucher: p.pkVoucher, period: p.period.slice(5, 7), voucherNo: p.voucherNo }) }),
  preRead: p => ({ kind: 'voucherByPk', bookPk: p.bookPk, pk: p.pkVoucher }),
  preDecide(p, rb) {
    if (!rb) return { decision: 'block', reason: '写前回读不到该凭证（可能已删除或 pk 错），不执行删除，转人工' };
    const diffs = [];
    if (N.toCents(rb.totalDebit) !== p.expect.totalDebitCents) diffs.push(`借方合计 ${rb.totalDebit} ≠ 期望 ${centsToStr(p.expect.totalDebitCents)}`);
    if (p.expect.explanation != null && rb.explanation !== p.expect.explanation) diffs.push('摘要不一致');
    if (p.voucherNo != null && String(rb.num) !== String(p.voucherNo)) diffs.push(`凭证号 ${rb.num} ≠ ${p.voucherNo}`);
    if (diffs.length) return { decision: 'block', reason: `写前回读与待删凭证不一致：${diffs.join('；')}` };
    return { decision: 'proceed', snapshot: rb };
  },
  parse: okResp,
  verifyQuery: p => ({ kind: 'voucherByPk', bookPk: p.bookPk, pk: p.pkVoucher }),
  verify: (p, res, rb) => (rb ? { ok: false, diffs: [{ field: 'voucher', expect: '已删除', actual: `仍存在 ${rb.period}期${rb.num}号` }] } : { ok: true, diffs: [] }),
  resolveQuery: p => ({ kind: 'voucherByPk', bookPk: p.bookPk, pk: p.pkVoucher }),
  resolve: (p, res, rb) => (rb ? { state: 'absent' } : { state: 'written', result: { deleted: true } }),
  advice: () => ['删除请求返回成功但凭证仍在：到 NCC 人工核对，不自动重试'],
  describeVerify: () => '写前按 pk 回读并核对借方合计/摘要/凭证号（不一致阻断）；写后按 pk 回读应不存在',
  throttle: 'none', timeoutKey: 'ncc',
});

/* ============================ 易税 ============================ */
const ysRowCheck = (p, rb) => {
  if (!rb) return { decision: 'block', reason: '写前回读：易税查不到这张票/明细行（未采集或 ID 已变），先同步' };
  if (LOCKED.includes(String(rb.operateStatus))) return { decision: 'block', reason: `易税状态 ${rb.operateStatus}（认证中/已认证/已转出）不能改` };
  return null;
};

def({
  target: 'yishui', action: 'bookKeep', label: '易税提交/回写（bookKeep：期间+凭证号+费用类型）', objectType: 'yishui_line',
  objectId: p => p.ysInvoiceId, lock: p => `ys:${p.ysInvoiceId}`,
  validate(p) {
    const b = [];
    try { ysKeys(p); } catch (e) { b.push(e.message); }
    if (!/^\d{4}-\d{2}$/.test(String(p && p.bookPeriod || ''))) b.push('bookPeriod 应为 YYYY-MM');
    if (!p || !/^\d+$/.test(String(p.bookNo || ''))) b.push('bookNo 应为凭证号数字');
    if (!p || !p.costType) b.push('缺费用类型（按票自己的记账科目推，推不出转人工，不猜）');
    return { blockers: b, warnings: [] };
  },
  build: (p, env) => Y.bookKeep(p, env.cfg),
  preRead: rowQuery,
  preDecide(p, rb, env) {
    const x = ysRowCheck(p, rb); if (x) return x;
    const S = submittedOf(env.cfg);
    if (S.includes(String(rb.operateStatus)) && String(rb.bookPeriod) === p.bookPeriod && String(rb.bookNo || '').trim() === String(p.bookNo) && String(rb.costType || '') === String(p.costType)) return { decision: 'noop', reason: '写前回读：易税已是目标期间/号/费用类型，不重复提交', snapshot: snap(rb) };
    if (S.includes(String(rb.operateStatus)) && String(rb.costType || '') && String(rb.costType) !== String(p.costType)) return { decision: 'block', reason: `易税已提交且费用类型为 ${rb.costTypeName || rb.costType}（目标 ${p.costType}）：改费用类型须走 yishui.costTypeFix（取消提交→重提），不直接覆盖` };
    if (rb.deductionCents == null) return { decision: 'block', reason: '易税还没算抵扣额，bookKeep 会被拒：先提交 yishui.deduction（D8 自动算抵扣）' };
    return { decision: 'proceed', snapshot: snap(rb) };
  },
  parse: okResp,
  verifyQuery: p => rowQuery(p),
  verify(p, res, rb, env) {
    const diffs = []; const S = submittedOf(env.cfg);
    if (!rb) return { ok: false, diffs: [{ field: 'row', expect: '存在', actual: '回读不到' }] };
    if (!S.includes(String(rb.operateStatus))) diffs.push({ field: 'operateStatus', expect: S.join('/'), actual: rb.operateStatus });
    if (String(rb.bookPeriod || '') !== p.bookPeriod) diffs.push({ field: 'bookPeriod', expect: p.bookPeriod, actual: rb.bookPeriod });
    if (String(rb.bookNo || '').trim() !== String(p.bookNo)) diffs.push({ field: 'bookNo', expect: p.bookNo, actual: rb.bookNo });
    if (String(rb.costType || '') !== String(p.costType)) diffs.push({ field: 'costType', expect: p.costType, actual: rb.costType });
    return { ok: !diffs.length, diffs };
  },
  resolveQuery: rowQuery,
  resolve(p, res, rb, env) { if (!rb) return { state: 'ambiguous', note: '回读不到明细行' }; return ACTIONS['yishui:bookKeep'].verify(p, res, rb, env).ok ? { state: 'written', result: {} } : { state: 'absent' }; },
  advice: (p, res, vr) => [`易税返回成功但回读不符：${(vr.diffs || []).map(d => `${d.field} 期望 ${d.expect} 实际 ${d.actual}`).join('；')}`, '处理：到易税提交页人工核对；如需改回走 yishui.costTypeFix / yishui.rewrite（经网关、带补偿）'],
  describeVerify: () => '写前回读明细行（认证/已是目标值则不写）；写后回读 operateStatus∈10/15/20 且 期间/凭证号/费用类型 与报文一致',
  throttle: BK, timeoutKey: 'yishui',
});

def({
  target: 'yishui', action: 'accept', label: '易税验收（acceptance/accept：10 已提交待验收 → 15 已验收待认证）', objectType: 'yishui_line',
  objectId: p => p.ysInvoiceId, lock: p => `ys:${p.ysInvoiceId}:accept`,
  validate(p) {
    const b = [];
    try { ysKeys(p); } catch (e) { b.push(e.message); }
    return { blockers: b, warnings: ['验收按易税明细行执行：同票多行必须逐行验，不能整票默认'] };
  },
  build: p => Y.acceptAccept(p),
  preRead: rowQuery,
  preDecide(p, rb, env) {
    const codes = (env && env.cfg && env.cfg.rules && env.cfg.rules.yishuiStatus && env.cfg.rules.yishuiStatus.codes) || {};
    const L = c => { const x = codes[String(c)]; return (x && x.label) || `状态 ${c}`; };
    if (!rb) return { decision: 'block', reason: '写前回读：易税查不到这张票/明细行（未采集或 ID 已变），先同步' };
    const st = String(rb.operateStatus == null ? '' : rb.operateStatus);
    if (st === '15') return { decision: 'noop', reason: `写前回读：已是「${L('15')}」，不重复验收`, snapshot: snap(rb) };
    if (st !== '10') return { decision: 'block', reason: `当前易税状态 ${st}（${L(st)}），只有「${L('10')}」能验收：未提交先走 bookKeep；18/19/20/25 不能动`, snapshot: snap(rb) };
    if (!rb.bookPeriod || String(rb.bookNo == null ? '' : rb.bookNo).trim() === '') return { decision: 'block', reason: '易税侧没有凭证期间/号：先提交（bookKeep）再验收', snapshot: snap(rb) };
    return { decision: 'proceed', snapshot: snap(rb) };
  },
  parse: okResp,
  verifyQuery: p => rowQuery(p), verifyTries: 3,
  verify(p, res, rb) {
    if (!rb) return { ok: false, diffs: [{ field: 'row', expect: '存在', actual: '回读不到' }] };
    return String(rb.operateStatus) === '15'
      ? { ok: true, diffs: [] }
      : { ok: false, diffs: [{ field: 'operateStatus', expect: '15', actual: rb.operateStatus }] };
  },
  resolveQuery: p => rowQuery(p),
  resolve(p, res, rb) { if (!rb) return { state: 'ambiguous', note: '回读不到明细行' }; return String(rb.operateStatus) === '15' ? { state: 'written', result: {} } : { state: 'absent' }; },
  advice: () => [
    '易税返回成功但回读仍不是 15：落账有延迟，稍后点「回读确认」，不自动重验',
    '若易税回「数据重复了，请检查一下提交信息」= 该行残留验收人/验收日期（状态被退回 10）：需先在易税取消验收再重验，本动作不自动取消',
  ],
  describeVerify: () => '写前回读（已是 15 不写、非 10 不写、无期间/号不写）；写后最多回读 3 次（间隔 2s），operateStatus=15 即通过',
  throttle: AC, timeoutKey: 'yishui',
});

def({
  target: 'yishui', action: 'collect', label: '易税采集到项目（collect）', objectType: 'yishui_line',
  objectId: p => p.ysInvoiceId, lock: p => `ys:${p.ysInvoiceId}:collect`,
  validate(p) { const b = []; try { ysKeys(p); } catch (e) { b.push(e.message); } if (!p || !p.deptId) b.push('缺易税部门 deptId'); return { blockers: b, warnings: [] }; },
  build: (p, env) => Y.collect(p, env.cfg, env.now),
  preRead: rowQuery,
  preDecide(p, rb, env) {
    if (rb && collectedOf(env.cfg).includes(String(rb.operateStatus))) {
      return { decision: 'noop', reason: `写前回读：已采集（${rb.operateStatus}），不重复采集`, snapshot: snap(rb) };
    }
    if (rb && env.cfg.rules.yishuiStatus.codes[rb.operateStatus]?.stage !== 'saved') {
      return { decision: 'block', reason: '易税回读状态不支持采集，请核对' };
    }
    return { decision: 'proceed', snapshot: snap(rb) };
  },
  parse: okResp,
  verifyQuery: rowQuery, verifyTries: 3,
  verify(p, res, rb, env) {
    const collected = collectedOf(env.cfg);
    return rb && collected.includes(String(rb.operateStatus)) ? { ok: true, diffs: [] }
      : { ok: false, diffs: [{ field: 'operateStatus', expect: collected.join('/'), actual: rb ? rb.operateStatus : '回读不到' }] };
  },
  resolveQuery: rowQuery,
  resolve(p, res, rb, env) {
    if (rb && collectedOf(env.cfg).includes(String(rb.operateStatus))) return { state: 'written', result: {} };
    if (rb && env.cfg.rules.yishuiStatus.codes[rb.operateStatus]?.stage === 'saved') return { state: 'absent' };
    return { state: 'ambiguous', note: '未能确认目标明细的采集状态' };
  },
  advice: () => ['采集返回成功但回读仍未采集：易税落账有延迟，稍后点"回读确认"；不自动重采'],
  describeVerify: () => '写前已采集不重复写。写后最多回读 3 次，按易税状态配置的 collected 集合判断',
  throttle: T, timeoutKey: 'yishui',
});

def({
  target: 'yishui', action: 'deduction', label: '易税计算抵扣额（invoice4submit/deduction）', objectType: 'yishui_line',
  objectId: p => p.ysInvoiceId, lock: p => `ys:${p.ysInvoiceId}:deduction`,
  validate(p) { const b = []; try { ysKeys(p); } catch (e) { b.push(e.message); } if (!p || !Number.isInteger(p.taxCents)) b.push('缺税额（整数分）'); if (p && p.selectType != null && !['0', '1'].includes(String(p.selectType))) b.push('selectType 只能是 0/1'); return { blockers: b, warnings: [] }; },
  build: (p, env) => Y.deduction(p, env.cfg),
  preRead: rowQuery,
  preDecide(p, rb, env) {
    const x = ysRowCheck(p, rb); if (x) return x;
    if (rb.deductionCents != null) return { decision: 'noop', reason: `写前回读：易税已有抵扣额 ${centsToStr(rb.deductionCents)}`, snapshot: snap(rb) };
    if (submittedOf(env.cfg).includes(String(rb.operateStatus))) return { decision: 'block', reason: `已提交（${rb.operateStatus}）的票不在这里算抵扣，转人工` };
    return { decision: 'proceed', snapshot: snap(rb) };
  },
  parse: okResp,
  verifyQuery: rowQuery, verifyTries: 2,
  verify(p, res, rb, env) {
    if (!rb || rb.deductionCents == null) return { ok: false, diffs: [{ field: 'deductionCents', expect: '非空', actual: rb ? null : '回读不到' }] };
    const expect = selectTypeOf(env.cfg, p) === '1' ? p.taxCents : 0;   // 勾选认证 → 易税回抵扣额=税额；不抵扣 → 0（R-01：只取易税结果，这里只核对）
    return rb.deductionCents === expect ? { ok: true, diffs: [] } : { ok: false, diffs: [{ field: 'deductionCents', expect, actual: rb.deductionCents }] };
  },
  resolveQuery: rowQuery,
  resolve: (p, res, rb) => (rb && rb.deductionCents != null ? { state: 'written', result: {} } : { state: 'absent' }),
  advice: (p, res, vr) => [`易税抵扣额回读与预期不符：${(vr.diffs || []).map(d => `${d.field} 期望 ${d.expect} 实际 ${d.actual}`).join('；')}；抵扣额只认易税结果，不自算，转人工核对票种/税额`],
  describeVerify: () => '写前回读（已有抵扣额不写；已提交阻断）；写后回读 deductionCents 非空且 = 税额（勾选认证）或 0（不抵扣）',
  throttle: DN, timeoutKey: 'yishui',
});

def({
  target: 'yishui', action: 'upload', label: '易税上传入池（OCR 识别 + 保存）', objectType: 'invoice_file',
  objectId: p => p.fileHash, lock: p => `file:${p.fileHash}`,
  validate(p, env) {
    const b = []; const w = [];
    if (!p || !/^[0-9a-f]{16,64}$/i.test(String(p.fileHash || ''))) b.push('缺文件哈希（幂等键）');
    if (p && p.size != null && (!Number.isInteger(p.size) || p.size <= 0)) b.push('文件大小非法');
    const mime = String(p && p.mime || '').toLowerCase();
    if (mime !== 'application/pdf') b.push(`F-149：非 PDF 附件（${mime || '未知类型'}）是否能被易税识别未经实测，不再把图片伪装成 PDF 上传，转人工（切换前实测）`);
    const name = String(p && p.fileName || '');
    const pat = ((env.cfg.rules.attachNonInvoice || {}).patterns || []).find(k => name.includes(k));
    if (pat && /发票/.test(name)) b.push(`F-280：文件名「${name}」命中非发票关键词「${pat}」但含“发票”，口径未裁决，转人工确认（不静默跳过、也不自动上传）`);
    return { blockers: b, warnings: w };
  },
  build: p => Y.upload({ ...p, uploadName: `wb${String(p.fileHash).slice(0, 12)}.pdf`, cacheName: `wb3_${String(p.fileHash).slice(0, 16)}` }),
  preRead: p => ({ kind: 'poolByHash', fileHash: p.fileHash, invNo: p.expectInvNo || null }),
  preDecide: (p, rb) => (Array.isArray(rb) && rb.length ? { decision: 'noop', reason: `写前回查：池中已有 ${rb.length} 张（${rb.map(x => x.invNo).join('、')}），不重复上传` } : { decision: 'proceed' }),
  parse(r) {
    const o = okResp(r); if (!o.ok) return o;
    if (r.duplicated) return { ok: true, result: { inPool: true, duplicated: true, invoices: r.invoices || [] } };
    if (r.saved === true && Array.isArray(r.savedIds) && r.savedIds.length) return { ok: true, result: { inPool: true, savedIds: r.savedIds, invoices: r.invoices || [] } };
    return { empty: true, note: '保存结果不明（无 savedIds 也非重复保存）' };
  },
  verifyQuery: (p, res) => ({ kind: 'poolByHash', fileHash: p.fileHash, invNo: (res.invoices && res.invoices[0] && res.invoices[0].invNo) || p.expectInvNo || null }),
  verify: (p, res, rb) => (Array.isArray(rb) && rb.length ? { ok: true, diffs: [] } : { ok: false, diffs: [{ field: 'pool', expect: '池中存在', actual: '回查不到' }] }),
  resolveQuery: p => ({ kind: 'poolByHash', fileHash: p.fileHash, invNo: p.expectInvNo || null }),
  resolve: (p, res, rb) => (Array.isArray(rb) && rb.length ? { state: 'written', result: { inPool: true } } : { state: 'absent' }),
  advice: () => ['上传返回成功但池中回查不到：不自动重传（重复上传会触发"已被保存"），稍后回读确认'],
  describeVerify: () => '写前按文件哈希/票号回查池（已在池不传）；写后回查池中存在',
  throttle: T, timeoutKey: 'yishui',
});

def({
  target: 'yishui', action: 'cancelSubmit', label: '易税取消提交（10→05，清空费用类型/期间/号/抵扣额）', objectType: 'yishui_line',
  objectId: p => p.ysInvoiceId, lock: p => `ys:${p.ysInvoiceId}`,
  validate(p) { const b = []; try { ysKeys(p); } catch (e) { b.push(e.message); } return { blockers: b, warnings: ['取消提交会清空费用类型/期间/号/抵扣额；写前快照存 outbox，需要恢复时按快照 bookKeep'] }; },
  build: p => Y.cancelSubmit(p),
  preRead: rowQuery,
  preDecide(p, rb, env) {
    const x = ysRowCheck(p, rb); if (x) return x;
    const st = String(rb.operateStatus);
    if (!submittedOf(env.cfg).includes(st)) return { decision: 'noop', reason: `写前回读：易税状态 ${st}，本就未提交`, snapshot: snap(rb) };
    if (st === '15') return { decision: 'block', reason: '已验收（15）的票要先取消验收：请走 yishui.rewrite / costTypeFix 多步流程（带补偿）' };
    return { decision: 'proceed', snapshot: snap(rb) };
  },
  parse: okResp,
  verifyQuery: rowQuery,
  verify: (p, res, rb, env) => (rb && !submittedOf(env.cfg).includes(String(rb.operateStatus)) ? { ok: true, diffs: [] } : { ok: false, diffs: [{ field: 'operateStatus', expect: '05', actual: rb ? rb.operateStatus : '回读不到' }] }),
  resolveQuery: rowQuery,
  resolve: (p, res, rb, env) => (rb && !submittedOf(env.cfg).includes(String(rb.operateStatus)) ? { state: 'written', result: {} } : { state: 'absent' }),
  advice: (p, res, vr, row) => ['取消提交回读不符，人工核对；写前快照：' + JSON.stringify((row && row.snapshot) || null)],
  describeVerify: () => '写前回读（15 阻断、未提交不写，并存快照）；写后回读 operateStatus 不在 10/15/20',
  throttle: T, timeoutKey: 'yishui',
});

/** 多步：重新回写 / 费用类型纠正（中途失败自动补偿回写入前，2026-11-26 17:28 用户已确认） */
const multi = (action, label, goalOf) => def({
  target: 'yishui', action, label, objectType: 'yishui_line', multiStep: true,
  objectId: p => p.ysInvoiceId, lock: p => `ys:${p.ysInvoiceId}`,
  validate(p) {
    const b = []; try { ysKeys(p); } catch (e) { b.push(e.message); }
    if (!p || !p.costType) b.push('缺目标费用类型（按票自己的记账科目推，推不出转人工）');
    if (action === 'rewrite' && (!/^\d{4}-\d{2}$/.test(String(p && p.bookPeriod || '')) || !/^\d+$/.test(String(p && p.bookNo || '')))) b.push('重新回写须给目标期间 YYYY-MM 与凭证号');
    return { blockers: b, warnings: ['多步写：每步经网关登记、步间 ≥4s 节流、写后回读；任一步失败自动补偿回写入前状态，补偿同样登记/节流/回读'] };
  },
  goal: goalOf,
  build: (p, env) => ({ multiStep: true, note: '按写前回读快照生成步骤，见 steps', example: Y.bookKeep({ ...p, ...goalOf(p, p.snapshot || {}) }, env.cfg) }),
  preRead: rowQuery,
  parse: okResp,
  describeVerify: () => '每步后回读：取消验收→≠15；取消提交→∉10/15/20；补算抵扣→非空；bookKeep→费用类型/期间/号=目标；恢复验收→15',
  throttle: STEP, timeoutKey: 'yishui',
});
multi('rewrite', '易税重新回写（取消验收→取消提交→补算抵扣→重提→恢复验收）', p => ({ costType: String(p.costType), bookPeriod: p.bookPeriod, bookNo: String(p.bookNo) }));
multi('costTypeFix', '易税费用类型纠正（期间/号不动，只改费用类型）', (p, cur) => ({ costType: String(p.costType), bookPeriod: cur.bookPeriod, bookNo: cur.bookNo == null ? null : String(cur.bookNo).trim() }));

/** 多步里的单步（不单独对外） */
const STEP_BUILD = {
  acceptCancel: p => Y.acceptCancel(p), cancelSubmit: p => Y.cancelSubmit(p), acceptAccept: p => Y.acceptAccept(p),
  deduction: (p, cfg) => Y.deduction(p, cfg), bookKeep: (p, cfg) => Y.bookKeep(p, cfg),
};

/* ============================ OA ============================ */
const oaVerify = (p, res, rb, build) => {
  const hits = OB.draftMatches(build(p), rb);
  if (hits.length === 1 && (!res || !res.fdId || hits[0].fdId === res.fdId)) return { ok: true, diffs: [], fdId: hits[0].fdId };
  return { ok: false, diffs: [{ field: 'draftBox', expect: `1 张同内容草稿${res && res.fdId ? '（fdId=' + res.fdId + '）' : ''}`, actual: `${hits.length} 张` }] };
};
const oaDef = (action, label, form, build, lockOf, objectType) => def({
  target: 'oa', action, label, objectType, objectId: lockOf, lock: p => lockOf(p),
  validate(p) { const b = []; try { build(p); } catch (e) { b.push(e.message); } return { blockers: b, warnings: ['只暂存到 OA 草稿箱，不提交审批；人工审核后自己提交'] }; },
  build: p => ({ method: 'BROWSER', path: `OA:${form}:暂存`, body: build(p) }),
  preRead: () => ({ kind: 'drafts', form }),
  preDecide: (p, rb) => { const hits = OB.draftMatches(build(p), rb); return hits.length ? { decision: 'block', reason: `写前回查草稿箱：已有 ${hits.length} 张同内容草稿（fdId ${hits.map(h => h.fdId).join('、')}），疑似已暂存，不重复暂存，转人工` } : { decision: 'proceed' }; },
  parse(r) { const o = okResp(r); if (!o.ok) return o; if (!r.fdId) return { empty: true, note: '暂存结果无 fdId' }; return { ok: true, result: { fdId: r.fdId, url: r.url || null } }; },
  verifyQuery: () => ({ kind: 'drafts', form }),
  verify: (p, res, rb) => oaVerify(p, res, rb, build),
  resolveQuery: () => ({ kind: 'drafts', form }),
  resolve(p, res, rb) { const hits = OB.draftMatches(build(p), rb); if (hits.length === 1) return { state: 'written', result: { fdId: hits[0].fdId } }; if (!hits.length) return { state: 'absent' }; return { state: 'ambiguous', note: `草稿箱有 ${hits.length} 张同内容草稿，需人工删重` }; },
  advice: (p, res, vr) => [`OA 暂存后草稿箱回查不符：${(vr.diffs || []).map(d => `${d.expect} / 实际 ${d.actual}`).join('；')}；到 OA 草稿箱人工核对，不自动重暂存`],
  describeVerify: () => `写前回查草稿箱（有同内容草稿则阻断）；写后回查草稿箱恰有 1 张同内容草稿（${form}）`,
  throttle: 'none', timeoutKey: 'oa',
});
oaDef('transfer.stage', 'OA 转账通知单暂存', '转账通知单', p => OB.O.transferStage(p).fields && OB.O.transferStage(p), p => `transfer:${p.candidateId}`, 'transfer_item');
oaDef('reserve.stage', 'OA 备用金补足暂存', '备用金补足', p => OB.O.reserveStage(p), p => `reserve:${p.batchKey}`, 'reserve_batch');
oaDef('reimb.stage', 'OA 报销汇总暂存', '报销汇总', p => OB.O.reimbStage(p), p => `reimb:${p.cycleKey}|${p.dept}|${p.category}`, 'reimb_summary');

function get(target, action) {
  const d = ACTIONS[`${target}:${action}`];
  if (!d) throw new GatewayError('UNKNOWN_ACTION', `网关未登记的外部写动作：${target}:${action}`);
  return d;
}
const list = () => Object.values(ACTIONS).map(d => ({ target: d.target, action: d.action, label: d.label, multiStep: !!d.multiStep, danger: !!d.danger, throttle: d.throttle, verify: d.describeVerify ? d.describeVerify() : '' }));

module.exports = { ACTIONS, STEP_BUILD, get, list, okResp, rowQuery, bookOf, wbBookByProId };
