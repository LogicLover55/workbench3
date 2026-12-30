'use strict';
/**
 * P7-#6  POST /api/vouchers/drafts/preview —— 生成预检（含"缺抵扣额先让易税算一次"）
 *
 * 等价移植对象：legacy/v2_workbench2/backend/controllers/vouchers.js#previewDrafts
 *   = deductionAutoService.ensureForDocs(oaIds, {apply:true}) + voucherDraftService.preview()
 *
 * 分工：
 *   - 本地推演：直接调 3.0 已移植的 legacy/services/voucherDraftService#preview（只读，不落库，逻辑不改）。
 *   - 算抵扣：**不再**另写一套 deductionAutoService，改为走 gateway/sources.js#deductionCandidates 找出
 *     "可抵扣票种 + 税额>0 + 易税抵扣额为空"的明细行，逐行经网关提交已注册的 `yishui:deduction`
 *     （写前回读、写后回读、节流、outbox 全套都在网关里）。
 *
 * 与 2.1 的刻意差异（任务书 §3-#6 明确要求，已记入报告）：
 *   2.1 把"触发易税算抵扣"硬编码成 apply:true，不看请求体——接口名字叫"预检"却会真实写易税。
 *   这里改成显式参数：`body.autoDeduction !== false` 时才触发（不传 = 与 2.1 行为一致），
 *   前端要"只看不写"时传 autoDeduction:false。
 *
 * 另：`body.apply` 对本接口无意义（预检本身不落库），沿用 2.1 语义，不因 apply 与否改变预检结果。
 */
const { err } = require('../localwrite/_core');
const { ensureForDocs } = require('./auto_deduction');

async function previewDrafts({ body }) {
  const b = body || {};
  const oaIds = Array.isArray(b.oaIds) ? b.oaIds.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
  if (!oaIds.length) throw err('PARAM_INVALID', '需提供 oaIds（数组，单据 id）');
  if (oaIds.length > 200) throw err('PARAM_INVALID', '一次最多 200 张单');
  if (b.offsets != null && (typeof b.offsets !== 'object' || Array.isArray(b.offsets))) throw err('PARAM_INVALID', 'offsets 必须是 {单据id: 调整分} 对象');

  const wantAuto = b.autoDeduction !== false;

  // 1) 先算抵扣额（可选）：只挑"可抵扣票种 + 税额>0 + 易税抵扣额为空"的行
  //    2026-12-03：实现抽到 p7/auto_deduction.js，与"生成草稿"共用同一段（2.1 也是共用）。
  const auto = wantAuto
    ? await ensureForDocs(oaIds)
    : { enabled: false, tried: 0, verified: 0, blocked: 0, failed: 0, errors: [], items: [] };

  // 2) 本地只读推演（3.0 已移植，逻辑不动）
  const svc = require('../app/queries/services/voucherDraftService');
  const out = svc.preview({ oaIds, offsets: b.offsets || null, receiptOrgFeeRate: b.receiptOrgFeeRate });
  if (wantAuto && (auto.tried || auto.errors.length || auto.blocked)) out.autoDeduction = auto;

  // 3) 与生成同口径的「落库前校验」补跑（2026-12-18）：
  //    preview() 的 ready/blockers 只覆盖 generate() 的渲染层判定；真正点「生成凭证草稿」时
  //    voucher_generate.generateDrafts 还会对每张草稿跑 validateLines（科目 PK、辅助档案、
  //    抵扣一致、重复草稿、只读层写缓存拒绝…）。以前这些差异要到落库那一刻才暴露 →
  //    预检说可生成、点生成才报错。这里对 ready 的单据补跑 validateLines，把阻断并进 blockers，
  //    保证 preview.ready === true 的单据点生成不会再被校验层拦下（外部依赖类阻断除外）。
  //    body.deep === false 可显式跳过（校验会现查 NCC 档案，离线/慢网时可只做快速预检）。
  const deep = b.deep !== false;
  let deepChecked = 0;
  if (deep) {
    for (const it of out.items) {
      if (!it.ready) continue;
      try {
        const g = svc.generate({ oaIds: [it.oaId], offsets: b.offsets || null, receiptOrgFeeRate: b.receiptOrgFeeRate });
        if (!g || !g.ok) continue;   // generate 层阻断已由 preview 同口径给出，不重复判
        const list = (g.drafts && g.drafts.length) ? g.drafts : (g.draft ? [g.draft] : []);
        const seenB = new Set((it.blockers || []).map(x => x.code));
        const seenW = new Set((it.warnings || []).map(x => x.code));
        const addB = [];
        for (const d of list) {
          const v = svc.validateLines({ book: d.book, lines: d.lines, docs: (d.meta && d.meta.docs) || [], draftId: null });
          for (const bl of ((v && v.blockers) || [])) {
            const code = (bl && bl.code) || 'validation_failed';
            if (seenB.has(code)) continue;
            seenB.add(code);
            addB.push({ code, message: (bl && bl.message) || code, stage: 'validate' });
          }
          for (const w of ((v && v.warnings) || [])) {
            const code = (w && w.code) || 'warning';
            if (seenW.has(code)) continue;
            seenW.add(code);
            (it.warnings = it.warnings || []).push({ code, message: (w && w.message) || code });
          }
        }
        if (addB.length) { it.blockers = (it.blockers || []).concat(addB); it.ready = false; }
        deepChecked += 1;
      } catch (e) {
        it.blockers = (it.blockers || []).concat([{
          code: (e && e.code) || 'validation_error',
          message: String((e && e.message) || e).slice(0, 300),
          stage: 'validate',
        }]);
        it.ready = false;
      }
    }
  }

  out._p7 = {
    autoDeductionParam: wantAuto ? 'on(默认，等同 2.1)' : 'off(显式关闭，本次未触发任何易税写)',
    deep,
    deepChecked,
  };
  return out;
}

module.exports = { previewDrafts };
