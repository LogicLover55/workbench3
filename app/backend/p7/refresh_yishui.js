'use strict';
/**
 * P7-#8  POST /api/vouchers/:id/refresh-yishui —— 刷新易税现值（读易税 → 写本地库）
 *
 * 等价移植对象：legacy/v2_workbench2/backend/services/yishuiActionService.js#refreshVoucher()
 *
 * 性质（调研报告 §#8 已指出）：对易税是**纯读**，唯一的"写"落在本地库。所以本文件：
 *   - 不登记任何网关动作，不落 outbox（避免用"外部写"的状态机去管一次只读查询）
 *   - 写库走 localwrite/_core.js#withWriteTx（BEGIN IMMEDIATE…COMMIT），审计走 logOperation
 *
 * 与 2.1 的差异（记入报告，需审计确认）：
 *   1. 2.1 的 applyRow 会连带 upsert `yishui_invoice`（发票池镜像）与 `invoice` 的抵扣额；这里**只**更新
 *      `yishui_invoice_line` 已存在的行（按 source_invoice_id 定位，缺 ID 时按 票号+项目+价税合计）。
 *      理由：写池表等于替同步链路做主，一旦字段口径不同会污染抵扣口径（R-01：抵扣额只认易税，但
 *      来源应是同步链路）。找不到本地行时本接口只报 `absent`，**不新建行**——新建行属同步的职责。
 *   2. 2.1 每张票只查一次（一票多行返回多行）；这里相同，但逐行单独比对、单独统计 changed/same。
 *   3. 状态重算沿用 3.0 的 sync.recalc（阶段 A/B/C），失败只记 recalcError。
 */
const dbm = require('../repo/db');
const ysr = require('../gateway/adapters/yishui_real');
const { cfg, withWriteTx, now, logOperation, err } = require('../localwrite/_core');

function recalcSafe(ids) {
  const list = (ids || []).filter(n => Number.isInteger(n) && n > 0);
  if (!list.length) return null;
  try {
    const sync = require('../localwrite/sync');
    const r = sync.recalc({ docIds: list, apply: true });
    return { docs: r.docs, changed: r.changed };
  } catch (e) { return { error: e.message }; }
}

async function refreshYishui({ params, body }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '凭证 id 非法');
  const apply = (body || {}).apply === true;
  if (apply || require('../gateway/runtime').inTestRunner()) require('../gateway/runtime').assertNoExternal();

  const dB = dbm.open(cfg());
  let v; let invs; let oaIds; let proId;
  try {
    v = dB.prepare('SELECT * FROM v3_ncc_voucher_active WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在或已消失（vanished）：${id}`);
    const book = (cfg().books.books || []).find(b => b.key === v.book);
    proId = book && book.yishui ? book.yishui.proId : null;
    if (!proId) throw err('BOOK_NCC_UNCONFIGURED', `账簿 ${v.book} 没配易税项目 id`);
    invs = dB.prepare(`SELECT i.id, i.invoice_no, i.invoice_type, i.total_cents, i.tax_cents, i.yishui_id
      FROM v3_invoice_voucher_relation_active r JOIN v3_invoice i ON i.id=r.invoice_id
      WHERE r.voucher_id=? ORDER BY i.id`).all(id);
    oaIds = dB.prepare('SELECT oa_id FROM v3_oa_voucher_relation_active WHERE voucher_id=?').all(id).map(x => x.oa_id);
  } finally { dB.close(); }

  const out = {
    ok: true, apply, version: 'p7-refresh-yishui-v1', action: 'refresh-yishui', voucherId: id,
    voucher: `${v.fiscal_year || ''}年${v.period}期第${v.voucher_no}号`, proId,
    items: [], summary: { total: 0, invoiceTotal: invs.length, changed: 0, same: 0, absent: 0, failed: 0 },
  };
  if (!invs.length) { out.ok = false; out.message = '本凭证没有关联发票'; return out; }

  const updates = [];   // 待落库：{lineId, before, after}
  for (const inv of invs) {
    let rows;
    try { rows = await ysr.rowsByInvoiceNo(inv.invoice_no, proId); }
    catch (e) {
      out.items.push({ invoiceId: inv.id, invNo: inv.invoice_no, result: 'failed', message: e.message });
      out.summary.failed++; continue;
    }
    if (!rows.length) {
      out.items.push({ invoiceId: inv.id, invNo: inv.invoice_no, result: 'absent', message: '易税里查不到这张票（可能只在本地登记过，还没录入易税）' });
      out.summary.absent++; continue;
    }
    const remoteTotal = rows.reduce((s, r) => s + Number(r.totalCents || 0), 0);
    const mismatch = Number.isInteger(inv.total_cents) && inv.total_cents !== remoteTotal
      ? { localCents: inv.total_cents, yishuiCents: remoteTotal, lineCount: rows.length } : null;

    const dB2 = dbm.open(cfg());
    let locals;
    try {
      locals = rows.map(r => (r.ysInvoiceId
        ? dB2.prepare(`SELECT id, operate_status, book_period, book_no, amount_tax_cents, deduction_cents, cost_type, cost_type_name
            FROM yishui_invoice_line WHERE source_invoice_id=?`).get(String(r.ysInvoiceId))
        : dB2.prepare(`SELECT id, operate_status, book_period, book_no, amount_tax_cents, deduction_cents, cost_type, cost_type_name
            FROM yishui_invoice_line WHERE inv_no=? AND IFNULL(source_invoice_id,'')='' AND IFNULL(amount_tax_cents,0)=?
            ORDER BY id DESC LIMIT 1`).get(inv.invoice_no, Number(r.totalCents || 0))));
    } finally { dB2.close(); }

    rows.forEach((r, idx) => {
      const local = locals[idx] || null;
      const it = {
        invoiceId: inv.id, invNo: inv.invoice_no, sourceInvoiceId: r.ysInvoiceId,
        lineTotalCents: r.totalCents, lineId: local ? local.id : null, result: 'same', before: null, after: null,
      };
      it.before = local ? { status: local.operate_status, bookPeriod: local.book_period, bookNo: local.book_no, totalCents: local.amount_tax_cents, deductionCents: local.deduction_cents, costType: local.cost_type } : null;
      it.after = { status: r.operateStatus, bookPeriod: r.bookPeriod, bookNo: r.bookNo, totalCents: r.totalCents, deductionCents: r.deductionCents, costType: r.costType };
      if (idx === 0 && mismatch) it.amountMismatch = mismatch;
      if (!local) { it.result = 'absent'; out.summary.absent++; out.items.push(it); return; }
      const same = String(local.operate_status || '') === String(r.operateStatus || '')
        && String(local.book_period || '') === String(r.bookPeriod || '')
        && String(local.book_no == null ? '' : String(local.book_no).trim()) === String(r.bookNo == null ? '' : r.bookNo)
        && Number(local.amount_tax_cents) === Number(r.totalCents)
        && Number(local.deduction_cents) === Number(r.deductionCents)
        && String(local.cost_type || '') === String(r.costType || '');
      it.result = same ? 'same' : 'changed';
      out.summary[same ? 'same' : 'changed']++;
      if (!same) updates.push({ lineId: local.id, invNo: inv.invoice_no, before: it.before, after: it.after, row: r });
      out.summary.total++;
      out.items.push(it);
    });
  }

  if (out.summary.failed === invs.length && !out.summary.total) {
    out.ok = false; out.message = '易税侧全部查询失败（见 items[].message），本地未做任何改动';
    return out;
  }
  if (!apply) { out.pendingUpdates = updates.length; return out; }
  if (!updates.length) { out.pendingUpdates = 0; return out; }

  withWriteTx((db) => {
    const ts = now();
    for (const u of updates) {
      db.prepare(`UPDATE yishui_invoice_line SET operate_status=?, book_period=?, book_no=?, amount_tax_cents=?,
          deduction_cents=?, cost_type=?, cost_type_name=? WHERE id=?`).run(
        u.row.operateStatus, u.row.bookPeriod, u.row.bookNo, u.row.totalCents,
        u.row.deductionCents, u.row.costType, u.row.costTypeName, u.lineId,
      );
      logOperation(db, { operationType: 'yishui_refresh', objectType: 'yishui_invoice_line', objectId: u.lineId, before: u.before, after: u.after });
    }
    logOperation(db, { operationType: 'yishui_refresh', objectType: 'voucher', objectId: id, before: null, after: { voucherId: id, lines: updates.length, at: ts } });
  });

  out.applied = updates.length;
  out.recalc = recalcSafe(oaIds);
  return out;
}

module.exports = { refreshYishui };
