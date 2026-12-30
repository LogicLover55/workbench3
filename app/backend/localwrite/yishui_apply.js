'use strict';
/**
 * 易税写入成功后的本地回写钩子（gateway/index.js#afterVerified → localApply）＋ 统一分发。
 *
 * 只在网关写后回读校验通过（verified）时被调用：既然期间/号/费用类型/状态刚被易税实时回读证实，
 * 就可以落到本地明细行，不必等下一轮易税同步。否则页面永远慢一步：
 *   「提交」成功后待验收清单还是空的（本地仍 05）；「验收」成功后待验收清单不减（本地仍 10）。
 *
 * 口径与 2.1 acceptService.run 一致：按 source_invoice_id + pro_id 定位**这一行**，
 * 只更新它自己，绝不按票号整票更新（同票多行分别提交/验收）。
 * 刻意不做的事：不在本地造源端行（抓不到就让同步去抓）；不接受缺源端行 ID 的更新（会误伤同票其它行）。
 */
const { withWriteTx, now, logOperation } = require('./_core');
const { applyNccVoucherWrite } = require('./ncc_apply');

function payloadOf(row) {
  if (row && row.request && row.request.payload) return row.request.payload;
  try { return (JSON.parse(row && row.request_json ? row.request_json : '{}') || {}).payload || {}; } catch (e) { return {}; }
}
function readbackOf(row) {
  const v = row && row.verify;
  if (v && v.readback) return v.readback;
  try { return JSON.parse((row && row.verify_json) || '{}').readback || null; } catch (e) { return null; }
}

function applyYishuiLineWrite(row, result) {
  if (!row || row.target !== 'yishui') return { skipped: true, reason: '非易税写，无需本地回写' };
  const action = String(row.action || '');
  // 2026-12-10：多步动作（costTypeFix / rewrite）原来也落不进来 —— 只认 accept/bookKeep，
  // 于是用户在页面上做完「费用类型纠正」，易税侧已经是 184/15，本地明细行还停在旧的
  // cost_type=null、状态未变 → 凭证详情「税目比对」空、外部进度一直红。
  // 多步动作的终态与 bookKeep 同源（回读值里带 operateStatus/bookPeriod/bookNo/costType），
  // 按 bookKeep 同样落库即可；末尾的 UPDATE 全部用 COALESCE，accept 支传 null 只是"不改"，
  // 不会把期间/号/费用类型清掉（2026-12-10 审计 #5 纠正原注释的错觉）。
  const MULTI = new Set(['costTypeFix', 'rewrite']);
  if (action !== 'accept' && action !== 'bookKeep' && !MULTI.has(action)) return { skipped: true, reason: `动作 ${action} 不改本地明细行状态` };

  const p = payloadOf(row);
  const ysId = p.ysInvoiceId == null ? '' : String(p.ysInvoiceId);
  const proId = p.proId == null ? '' : String(p.proId);
  if (!ysId) throw new Error('写入 payload 缺易税源端行 ID（ysInvoiceId），不能定位本地明细行（不按票号盲更新）');
  if (!proId) throw new Error('写入 payload 缺易税项目 proId，不能定位本地明细行');

  const rb = readbackOf(row) || {};
  const ts = now();

  return withWriteTx((db) => {
    const line = db.prepare(`SELECT id, inv_no, operate_status, book_period, book_no, cost_type
      FROM yishui_invoice_line WHERE source_invoice_id=? AND pro_id=? ORDER BY id DESC LIMIT 1`).get(ysId, proId);
    if (!line) throw new Error(`本地无易税明细行（source_invoice_id=${ysId} / pro_id=${proId}），请先同步易税后再回写`);

    // 2026-12-09：抵扣额也一起落。之前只回写状态/期间/号/费用类型，deduction_cents 留在 null，
    //   本地快照就一直说"这票还没算抵扣"，下次回写/重算又排一条 deduction 待办（易税侧其实早有 0）。
    //   只认刚回读到的值，回读没给就不动（COALESCE 保留原值）。
    let next;
    if (action === 'accept') {
      // 2026-12-10：cost_type_name 必须显式给 null（node:sqlite 不接受 undefined 绑定）。
      // 缺这个键时 accept 网关回读已 verified、本地钩子却报 "cannot be bound to SQLite parameter 5"，
      // 状态永远停在 10 —— 正是「回写绿色但没验收」在本地侧的成因之一。
      next = { operate_status: '15', book_period: null, book_no: null, cost_type: null, cost_type_name: null, deduction_cents: null };
      if (String(line.operate_status) === '15') return { skipped: true, reason: '本地已是 15，无需更新', lineId: line.id };
    } else {
      // bookKeep：状态以实时回读为准（通常是 10；对已验收的票重提时会保持 15），期间/号/费用类型同源
      // 2026-12-10：费用类型名称也一起落 —— 原来只写 cost_type，name 留在旧值，
      //   于是页面出现「184 其他」这种自相矛盾的显示（220691 由 202 改成 184 后就是）。
      next = {
        operate_status: rb.operateStatus == null ? '10' : String(rb.operateStatus),
        book_period: rb.bookPeriod != null ? String(rb.bookPeriod) : (p.bookPeriod == null ? null : String(p.bookPeriod)),
        book_no: rb.bookNo != null ? String(rb.bookNo).trim() : (p.bookNo == null ? null : String(p.bookNo)),
        cost_type: rb.costType != null ? String(rb.costType) : (p.costType == null ? null : String(p.costType)),
        cost_type_name: rb.costTypeName != null ? String(rb.costTypeName) : null,
        deduction_cents: rb.deductionCents == null ? null : Number(rb.deductionCents),
      };
    }

    db.prepare(`UPDATE yishui_invoice_line
        SET operate_status=?, book_period=COALESCE(?,book_period), book_no=COALESCE(?,book_no),
            cost_type=COALESCE(?,cost_type), cost_type_name=COALESCE(?,cost_type_name),
            deduction_cents=COALESCE(?,deduction_cents), fetched_at=?
      WHERE source_invoice_id=? AND pro_id=?`)
      .run(next.operate_status, next.book_period, next.book_no, next.cost_type, next.cost_type_name, next.deduction_cents, ts, ysId, proId);

    logOperation(db, {
      operationType: action === 'accept' ? 'yishui.accept' : 'yishui.bookKeep',
      objectType: 'yishui_line', objectId: String(line.id),
      before: { operate_status: line.operate_status, book_period: line.book_period, book_no: line.book_no, cost_type: line.cost_type },
      after: { operate_status: next.operate_status, book_period: next.book_period, book_no: next.book_no, cost_type: next.cost_type, deduction_cents: next.deduction_cents, outboxId: row.id, action },
      operator: 'gateway',
    });
    return { lineId: line.id, invNo: line.inv_no, action, from: line.operate_status, to: next.operate_status };
  });
}

/** 统一钩子：按 target 分发（server.js / gateway/runtime.js 都注入这个） */
function applyLocalWrite(row, result) {
  if (!row) return { skipped: true, reason: '空 outbox 行' };
  if (row.target === 'ncc') return applyNccVoucherWrite(row, result);
  if (row.target === 'yishui') return applyYishuiLineWrite(row, result);
  return { skipped: true, reason: `目标 ${row.target} 无本地回写` };
}

module.exports = { applyLocalWrite, applyYishuiLineWrite };
