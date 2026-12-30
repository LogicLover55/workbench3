'use strict';
/**
 * 同步后自动算抵扣额（2026-12-08 用户口径，替代"等生成凭证预检才算"）
 *
 * 用户原话（2026-12-08）：
 *   「必须走易税计算，规则需要变动，不要再等生成凭证预检，把前置工作能自动化的全部自动化处理掉，
 *     OA 流程批完、抓到对应发票后，直接在易税中进行采集、计算抵扣额；提交是下一步
 *     （计算抵扣额不需要等到实际提交时再做）」
 *
 * 与旧链路的关系：
 *   - p7/auto_deduction.ensureForDocs 仍然保留（预检/生成时兜底），本模块是它的「提前触发版」：
 *     不按单据、不等人点，同步一结束就把所有「易税还没给抵扣额」的票算一遍。
 *   - 抵扣额仍然只取易税结果（R-01 不变）：本模块只负责「催易税算 + 把结果抄回来」，
 *     不按票种/税率自算一分钱。易税不给就是不给，继续留在 missing 里报出来。
 *
 * 候选（六条同时成立，一条不满足就不碰）：
 *   1) 易税明细行 deduction_cents 为空         —— 已有值的不重复算（网关写前回读也会再挡一次）
 *   2) 票面税额 > 0                            —— 零税额票没有可抵扣判断
 *   3) 票种在 deduction.json#deductibleTypes（或 preferNonDeductibleTypes，90 先按不抵扣过易税）—— 唯一来源
 *   4) 易税状态 ∈ 01/05                        —— 10/15/20 已提交，网关 preDecide 会 block，别浪费节流
 *   5) 有 source_invoice_id                    —— 没有源端行 ID 提交不安全（会打错票）
 *   6) invoice.deduction_status ≠ confirmed     —— 人工已核对的票不自动改
 *
 * 节流：由网关保证（app.json#throttle.yishuiWriteIntervalMs ≥ 4000ms，跨进程共享 v3_write_throttle）。
 * 本模块自己不再 sleep，避免双重节流把一轮拖到几十分钟。
 *
 * 落库：网关 verified 后才写。值只取网关回读的 deductionCents，不取本模块的预期值。
 */

const dbm = require('../repo/db');
const { withWriteTx, logOperation, now, cfg } = require('./_core');
const rt = require('../gateway/runtime');

const VERSION = 'deduction-auto-v1';
const DEFAULT_LIMIT = 40;

/**
 * 候选票（按开票日期升序，先算老的）
 * @param {string[]} [only] 只算这些票号（上传链用：刚上传的票只算自己，不扫全库）
 */
function candidates(db, R, limit, only, proId) {
  // 2026-12-27：90 等「优先不抵扣但先过易税」票种同样纳入候选（先按 selectType=0 算，失败再回退 1）
  const types = [...((R.deduction || {}).deductibleTypes || []), ...((R.deduction || {}).preferNonDeductibleTypes || [])].map(String);
  const uniqTypes = [...new Set(types)];
  if (!uniqTypes.length) return [];
  const ph = uniqTypes.map(() => '?').join(',');
  const statuses = require('../domain/rules/labels').yishuiStatuses('canDeduct', R);
  const nos = Array.isArray(only) ? [...new Set(only.map(String).filter(Boolean))] : [];
  if (Array.isArray(only) && !nos.length) return [];
  const project = proId ? [String(proId)] : [];
  const scope = project.length ? ' AND l.pro_id=?' : '';
  const guard = nos.length ? '' : require('./upload_tasks').excludePending(db, 'l.inv_no');
  const inNos = nos.length ? ` AND l.inv_no IN (${nos.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT l.id AS lineId, l.inv_no AS invNo, l.inv_type AS invType, l.tax_cents AS taxCents,
      l.pro_id AS proId, l.source_invoice_id AS ysInvoiceId, l.operate_status AS operateStatus,
      l.billing_date AS billingDate
    FROM yishui_invoice_line l
   WHERE l.deduction_cents IS NULL
     AND IFNULL(l.tax_cents,0) > 0
     AND l.inv_type IN (${ph})
     AND IFNULL(l.operate_status,'') IN (${statuses.map(() => '?').join(',')})${scope}${guard}
     AND IFNULL(l.source_invoice_id,'') <> ''
     AND EXISTS (SELECT 1 FROM invoice i WHERE i.invoice_no = l.inv_no
                  AND IFNULL(i.deduction_status,'') <> 'confirmed')${inNos}
   ORDER BY IFNULL(l.billing_date,'') , l.id
   LIMIT ?`).all(...uniqTypes, ...statuses, ...project, ...nos, limit);
  const seen = new Set();
  return rows.filter(r => (seen.has(r.lineId) ? false : (seen.add(r.lineId), true)));
}

/**
 * 跑一轮
 * @param {{limit?:number, operator?:string, dryRun?:boolean}} opt
 * @returns {Promise<object>}
 */
async function run(opt = {}) {
  const c = cfg();
  const R = c.rules || {};
  const conf = (R.status && R.status.deduction) || {};
  const minLimit = Array.isArray(opt.invNos) ? Math.max(1, opt.invNos.length) : 1;
  const limit = Math.min(200, Math.max(minLimit, Number(opt.limit) || Number(conf.autoCalcOnSyncLimit) || DEFAULT_LIMIT));
  const out = {
    version: VERSION, enabled: false, candidates: 0, tried: 0, verified: 0, blocked: 0, failed: 0,
    skipped: 0, writtenCents: 0, items: [], note: null,
  };

  // 开关：规则里显式关掉就整段不动（默认开）
  if (conf.autoCalcOnSync === false) { out.note = '规则已关闭（status.json#deduction.autoCalcOnSync=false）'; return out; }

  const dB = dbm.open(c);
  let cands;
  try { cands = candidates(dB, R, limit, opt.invNos, opt.proId); } finally { try { dB.close(); } catch (e) { /* ignore */ } }
  out.candidates = cands.length;
  if (!cands.length) { out.note = '没有待算抵扣额的票'; return out; }

  // 网关：单测/脚本直调时未初始化 → 由 ensureLocal 自建（子进程路径）；建不出来就如实报 disabled
  try { rt.ensureLocal && rt.ensureLocal(c); } catch (e) { out.note = `网关不可用：${e.message}`; return out; }
  if (!rt.isLive()) { out.note = '外部写未开启（externalWrite 非 live/enabled），不代算；抵扣额仍只认易税结果'; return out; }
  out.enabled = true;

  const items = [];
  const preferTypes = (((R.deduction || {}).preferNonDeductibleTypes) || []).map(String);
  for (const cand of cands) {
    if (opt.dryRun) { items.push({ invNo: cand.invNo, result: 'would-submit' }); out.skipped++; continue; }
    out.tried++;
    let r;
    const payload = {
      invNo: cand.invNo, ysInvoiceId: String(cand.ysInvoiceId), proId: String(cand.proId || ''),
      invType: cand.invType, taxCents: Number(cand.taxCents),
    };
    const meta = { objectType: 'yishui_line', objectId: String(cand.ysInvoiceId), itemKey: `ded:${cand.lineId}` };
    try {
      r = await rt.submit('yishui', 'deduction', payload, meta);
      // 2026-12-27 用户裁决：优先不抵扣票种（90）先按 selectType=0 过易税；易税明确拒绝（failed）且税额>0
      //    → 回退 selectType=1 让易税按可抵扣算，抵扣额以易税回读结果为准。
      //   只对 failed（明确拒绝、未写入）回退；write_unknown 绝不重试。
      let fellBack = false;
      if (preferTypes.includes(String(cand.invType)) && Number(cand.taxCents) > 0 && r && r.status === 'failed') {
        fellBack = true;
        r = await rt.submit('yishui', 'deduction', { ...payload, selectType: '1' },
          { ...meta, itemKey: `ded:${cand.lineId}:fb` });
      }
      if (fellBack && r) r.fellBack = true;
    } catch (e) {
      // 网关自身拒绝（租约被占/未初始化/测试进程）：整轮停，不逐张重试烧节流
      out.failed++;
      items.push({ invNo: cand.invNo, result: 'error', code: e.code || null, message: String(e.message || e).slice(0, 200) });
      if (['LEASE_BUSY', 'LIVE_DISABLED', 'EXTERNAL_DENIED'].includes(e.code)) {
        out.tried--;   // 网关自身拒绝 = 一张都没真提交，回退计数（tried 是"提交张数"，也是审计写不写的门槛）
        out.note = `本轮中止：${e.message}`;
        break;
      }
      continue;
    }

    const st = r && r.status;
    if (st === 'verified' || st === 'noop') {
      let ded = r && r.verify && r.verify.readback ? r.verify.readback.deductionCents : null;
      // 幂等命中（DUPLICATE_VERIFIED）时网关返回的 view 不带 verify，只能回 outbox 记录取回读值。
      // 这种情况真实存在：上一轮已经算成功但本地回写失败、或人工先跑过一次。
      if (ded == null && r && r.outboxId && rt.store()) {
        const row = rt.store().outbox.get(r.outboxId);
        if (row && row.verify && row.verify.readback) ded = row.verify.readback.deductionCents;
      }
      if (ded == null) {
        // verified 但回读没有值：不写 0（0 等于"易税认定不抵扣"，是结论不是缺省）
        out.failed++;
        items.push({ invNo: cand.invNo, result: 'verified-no-value', outboxId: r.outboxId || null });
        continue;
      }
      writeBack(cand, ded, opt.operator || 'sync', opt.invoiceId);
      out.verified++;
      out.writtenCents += Number(ded);
      items.push({ invNo: cand.invNo, invType: cand.invType, result: st === 'verified' ? 'verified' : 'noop', deductionCents: Number(ded), outboxId: r.outboxId || null, ...(r.fellBack ? { selectType: '1', fellBack: true } : {}) });
      continue;
    }
    if (st === 'blocked' || st === 'rejected' || st === 'failed') {
      out.blocked++;
      items.push({ invNo: cand.invNo, result: st, reason: r.reason || null, outboxId: r.outboxId || null, ...(r.fellBack ? { selectType: '1', fellBack: true } : {}) });
      continue;
    }
    // write_unknown / dry-run 等：结果不确定，绝不重写，留给人工"回读确认"
    out.failed++;
    items.push({ invNo: cand.invNo, result: st || 'unknown', reason: r && r.reason || null, outboxId: r && r.outboxId || null });
  }

  out.items = items.slice(0, 50);
  out.note = out.tried
    ? `本轮提交 ${out.tried} 张：易税给出抵扣额 ${out.verified} 张（合计 ${(out.writtenCents / 100).toFixed(2)} 元），未给出 ${out.blocked + out.failed} 张`
    : (out.note || '未提交');

  // 审计只在真正向易税提交过（tried > 0）时写：dry-run 与"网关不可用/无候选"不算一轮动作，
  // 不该在库里留痕——否则测试进程跑一次 apply:true 就会写进 test.db（已实测破坏"测试零写入"底线）。
  if (out.tried > 0) {
    try {
      withWriteTx(db => logOperation(db, {
        operationType: 'yishui_deduction_auto', objectType: 'invoice',
        objectId: String(out.tried),
        after: { ...out, items: out.items.slice(0, 20) },
        operator: opt.operator || 'sync',
      }));
    } catch (e) { /* 审计写失败不掩盖业务结果 */ }
  }

  return out;
}

/** 回写：易税明细行 + 票面（confirmed 的票一律不动） */
function writeBack(cand, dedCents, operator, invoiceId = null) {
  return withWriteTx(db => {
    const ts = now();
    const line = db.prepare(`UPDATE yishui_invoice_line SET deduction_cents=?, fetched_at=?
      WHERE id=? AND inv_no=? AND pro_id IS ? AND source_invoice_id=?`)
      .run(Number(dedCents), ts, cand.lineId, cand.invNo, cand.proId, cand.ysInvoiceId);
    if (!line.changes) throw new Error('明细归属已变化，停止抵扣额回写');
    db.prepare(`UPDATE invoice SET deductible_cents=?, deduction_status='pending', updated_at=?
      WHERE invoice_no=? AND (? IS NULL OR id=?) AND IFNULL(deduction_status,'')<>'confirmed'`)
      .run(Number(dedCents), ts, cand.invNo, invoiceId, invoiceId);
  });
}

/**
 * 手动补跑入口（POST /api/v3/invoices/deduction-run）
 * 遵守 localwrite 统一约定：body.apply !== true 时只列候选（dry-run），不连易税、不写库。
 */
async function routeRun({ body } = {}) {
  const b = body || {};
  return run({ limit: Number(b.limit) || undefined, dryRun: b.apply !== true, operator: b.operator || 'web' });
}

module.exports = { run, candidates, writeBack, routeRun, VERSION };
