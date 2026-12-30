'use strict';
/**
 * 缺抵扣额时先让易税算一次（2.1 deductionAutoService.ensureForDocs 的 3.0 等价物）
 *
 * 为什么单独抽出来：预检（p7/draft_preview.js）和生成（localwrite/voucher_generate.js）都要用，
 * 2.1 也是两个入口共用同一个 ensureForDocs。抽成一个模块，避免两处各写一套、口径漂移。
 *
 * 做法与 2.1 的差异：不复制 deductionAutoService，而是用 gateway/sources.js#deductionCandidates
 * 找出"可抵扣票种 + 税额>0 + 易税抵扣额为空"的明细行，逐行经网关提交已注册的 `yishui:deduction`
 * （写前回读、写后回读、节流、outbox 全套都在网关里）。
 *
 * 调用方必须自己决定要不要写：本模块只要被调用就会真提交易税。预检默认 on 是同 2.1 行为，
 * 传 autoDeduction:false 才是纯只读。
 */
const dbm = require('../repo/db');
const { createSources } = require('../gateway/sources');
const rt = require('../gateway/runtime');
const { cfg } = require('../localwrite/_core');

/**
 * @param {number[]} oaIds 单据 id
 * @returns {Promise<{enabled:boolean,tried:number,verified:number,blocked:number,failed:number,errors:Array,items:Array}>}
 */
async function ensureForDocs(oaIds) {
  const auto = { enabled: true, tried: 0, verified: 0, blocked: 0, failed: 0, errors: [], items: [] };
  const dB = dbm.open(cfg());
  let cands;
  try { cands = createSources(dB, cfg()).deductionCandidates(oaIds); } finally { dB.close(); }

  for (const c of cands.items || []) {
    if (!c.willSubmit) { auto.items.push({ invNo: c.invNo, result: 'skipped', message: c.note }); continue; }
    auto.tried++;
    try {
      const payload = c.willSubmit.payload;
      const prefer = ((((cfg().rules || {}).deduction || {}).preferNonDeductibleTypes) || []).map(String);
      let r = await rt.submit('yishui', 'deduction', payload, {
        objectType: 'yishui_line', objectId: String(payload.ysInvoiceId),
      });
      // 2026-12-27：90 等优先不抵扣票种先按 selectType=0 过易税；明确拒绝（failed）且税额>0 → 回退 selectType=1
      let fellBack = false;
      if (prefer.includes(String(payload.invType)) && Number(payload.taxCents) > 0 && r && r.status === 'failed') {
        fellBack = true;
        r = await rt.submit('yishui', 'deduction', { ...payload, selectType: '1' }, {
          objectType: 'yishui_line', objectId: String(payload.ysInvoiceId),
        });
      }
      auto.items.push({ invNo: c.invNo, ysInvoiceId: payload.ysInvoiceId, result: r.status, outboxId: r.outboxId || null, reason: r.reason || null, ...(fellBack ? { selectType: '1', fellBack: true } : {}) });
      if (r.status === 'verified') auto.verified++;
      else if (r.status === 'blocked' || r.status === 'rejected') auto.blocked++;
      else auto.failed++;
    } catch (e) {
      auto.failed++;
      auto.errors.push({ invNo: c.invNo, message: e.message, code: e.code || 'INTERNAL' });
    }
  }
  return auto;
}

module.exports = { ensureForDocs };
