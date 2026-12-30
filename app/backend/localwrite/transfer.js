'use strict';
/**
 * transfer.override / transfer.manual / transfer.manual.remove / transfer.items.noFlow / transfer.linkDocs
 * —— 批量转账通知单：候选覆写、手工候选、批次项标记、单据回填与凭证关联。
 *
 * 等价移植来源：legacy/v2_workbench2/backend/services/transferService.js#saveOverride/addManual/removeManual
 *   + legacy/.../services/transferVoucherService.js#markNoFlow/linkDocs
 *
 * 存储落点的刻意差异（已记入 db/migrations/0005_transfer_reserve_override.sql 顶部注释，供用户核实）：
 *   2.1 的 override/manual 写 workbench2/data/*.json；3.0 里那份数据只作为只读快照存在
 *   （3.0 只读查询层对快照目录的任何写操作一律 ReadOnlyViolation，且快照本身
 *   会被下次同步整体覆盖，不是可靠落点）。改落 3.0 自己的 v3_transfer_override / v3_transfer_manual
 *   表（_core.js 范式："本模块只改 3.0 自己的 SQLite 业务表"）。这两张表目前只被本文件写入/预览，
 *   还没有接回 GET /api/transfer/candidates 的展示合并（那个查询函数在本次任务文件边界之外）。
 *
 * items/no-flow 与 link-docs 两个操作改的是既有的 transfer_batch_item / voucher_draft /
 * oa_voucher_relation 表（2.1 同款表，3.0 ported 时已带过来），不涉及上面的存储落点差异。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

/** 候选类型 → 默认款项类别标签（照抄 2.1 transferService.js#KIND_OF） */
const KIND_OF = { SBFL: '社保费', GZ: '工资', 'GZ-LABOR': '工资', FUEL: '车辆燃油', LEASE: '车辆租赁', XCC: '差旅', TRAVEL: '差旅', OTHER: '其他' };

function nowStr() {
  // 与 2.1 nowStr()（new Date().toLocaleString('sv-SE')）同格式：YYYY-MM-DD HH:MM:SS
  return now();
}

/** POST /api/transfer/override —— 候选覆写月份/摘要/状态（写 v3_transfer_override） */
function override({ body }) {
  const b = body || {};
  const id = String(b.id || '').trim();
  if (!id) throw err('BAD_REQUEST', '缺少候选 id');
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const before = db.prepare('SELECT * FROM v3_transfer_override WHERE candidate_id=?').get(id) || null;

    if (b.reset === true) {
      const preview = { id, apply, reset: true, before, after: null };
      if (!apply) return { ...preview, dryRun: true };
      db.prepare('DELETE FROM v3_transfer_override WHERE candidate_id=?').run(id);
      logOperation(db, { operationType: 'transfer_override_reset', objectType: 'transfer_override', objectId: id, before, after: null, operator: b.operator || 'web' });
      return { ...preview, dryRun: false, ok: true };
    }

    const cur = before || { candidate_id: id, month: null, summary: null, status: null, doc_no: null, note: null };
    const after = { ...cur };
    if (b.month != null) after.month = String(b.month).replace(/月/g, '');
    if (b.summary != null) after.summary = String(b.summary).trim();
    if (b.status != null) {
      if (!['issued', 'pending', 'skip'].includes(b.status)) throw err('BAD_REQUEST', '状态只能是 issued / pending / skip');
      after.status = b.status;
    }
    if (b.docNo != null) after.doc_no = b.docNo;
    if (b.note != null) after.note = b.note;

    const preview = { id, apply, before, after: { ...after, updated_at: undefined } };
    if (!apply) return { ...preview, dryRun: true };

    const ts = nowStr();
    db.prepare(`INSERT INTO v3_transfer_override (candidate_id, month, summary, status, doc_no, note, updated_at)
        VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET
        month=excluded.month, summary=excluded.summary, status=excluded.status,
        doc_no=excluded.doc_no, note=excluded.note, updated_at=excluded.updated_at`)
      .run(id, after.month, after.summary, after.status, after.doc_no, after.note, ts);
    logOperation(db, { operationType: 'transfer_override', objectType: 'transfer_override', objectId: id, before, after, operator: b.operator || 'web' });
    return { ...preview, dryRun: false, ok: true, saved: { ...after, updatedAt: ts } };
  });
}

/** POST /api/transfer/manual —— 手工添加一行候选（写 v3_transfer_manual） */
function manual({ body }) {
  const b = body || {};
  const { sourceType, projectLabel, summary, month, amount, sourceDoc } = b;
  if (!KIND_OF[sourceType]) throw err('BAD_REQUEST', `类型不对：${sourceType}`);
  const label = String(projectLabel || '').trim();
  if (!label) throw err('BAD_REQUEST', '项目必填');
  const summ = String(summary || '').trim();
  if (!summ) throw err('BAD_REQUEST', '摘要必填');
  const m = String(month == null ? '' : month).replace(/[^0-9]/g, '');
  if (!/^\d{1,2}$/.test(m) || Number(m) < 1 || Number(m) > 12) throw err('BAD_MONTH', '月份必须是 1-12 数字');
  const amt = Number(amount);
  if (!(amt > 0)) throw err('BAD_REQUEST', '金额必须大于 0');
  const apply = b.apply === true;

  const mm = String(Number(m)).padStart(2, '0');
  // 照抄 2.1：body.kind 命中 KIND_OF 的 key（即允许用款项类型代码覆写）才采用，否则按 sourceType 取默认标签
  const kind = KIND_OF[b.kind] ? b.kind : KIND_OF[sourceType];
  const amountCents = Math.round(amt * 100);
  const id = `MANUAL|${sourceType}|${Date.now()}`;
  const item = {
    id, sourceType, sourceDoc: String(sourceDoc || '').trim() || '手工添加', sourceUnit: '', sourceCreate: nowStr(),
    period: `${new Date().getFullYear()}-${mm}`, projectLabel: label, kind,
    amountCents, baseCents: amountCents, taxCents: 0, formula: '手工添加', summary: summ, depositMonth: Number(m), detail: {},
  };
  const preview = { apply, item };
  if (!apply) return { ...preview, dryRun: true };

  return withWriteTx((db) => {
    db.prepare(`INSERT INTO v3_transfer_manual
        (id, source_type, source_doc, source_unit, source_create, period, project_label, kind,
         amount_cents, base_cents, tax_cents, formula, summary, deposit_month, detail_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(item.id, item.sourceType, item.sourceDoc, item.sourceUnit, item.sourceCreate, item.period, item.projectLabel,
        item.kind, item.amountCents, item.baseCents, item.taxCents, item.formula, item.summary, item.depositMonth,
        JSON.stringify(item.detail), nowStr());
    logOperation(db, { operationType: 'transfer_manual_add', objectType: 'transfer_manual', objectId: item.id, before: null, after: item, operator: b.operator || 'web' });
    return { ...preview, dryRun: false, ok: true };
  });
}

/** POST /api/transfer/manual/remove —— 删除手工候选（只允许删 MANUAL| 开头的，顺带清其 override） */
function manualRemove({ body }) {
  const b = body || {};
  const id = String(b.id || '').trim();
  if (!/^MANUAL\|/.test(id)) throw err('BAD_REQUEST', '只能删除手工添加的行');
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const row = db.prepare('SELECT * FROM v3_transfer_manual WHERE id=?').get(id) || null;
    const ov = db.prepare('SELECT * FROM v3_transfer_override WHERE candidate_id=?').get(id) || null;
    const preview = { id, apply, found: !!row, willRemoveOverride: !!ov };
    if (!apply) return { ...preview, dryRun: true };

    db.prepare('DELETE FROM v3_transfer_manual WHERE id=?').run(id);
    db.prepare('DELETE FROM v3_transfer_override WHERE candidate_id=?').run(id);
    logOperation(db, { operationType: 'transfer_manual_remove', objectType: 'transfer_manual', objectId: id, before: { manual: row, override: ov }, after: null, operator: b.operator || 'web' });
    return { ...preview, dryRun: false, ok: true };
  });
}

/**
 * POST /api/transfer/items/no-flow —— 人工判定「无需发起流程，直接生成凭证」
 * 等价移植：transferVoucherService.js#markNoFlow（改 transfer_batch_item.no_flow/no_flow_note）。
 */
function noFlow({ body }) {
  const b = body || {};
  const ids = (b.itemIds || []).map(Number).filter(Boolean);
  if (!ids.length) throw err('PARAM_INVALID', '需提供 itemIds');
  const cancel = b.cancel === true;
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const ph = ids.map(() => '?').join(',');
    const items = db.prepare(`SELECT id,summary,kind,project_label,amount_cents,no_flow FROM transfer_batch_item WHERE id IN (${ph})`).all(...ids);
    if (items.length !== ids.length) throw err('NOT_FOUND', '有明细行不存在，请刷新批次');

    const plan = items.map(it => ({
      itemId: it.id, summary: it.summary, projectLabel: it.project_label, amountCents: it.amount_cents,
      from: Number(it.no_flow) === 1 ? 'no_flow' : 'flow', to: cancel ? 'flow' : 'no_flow',
      note: b.note ? String(b.note).trim() : null,
    }));
    if (!apply) return { apply: false, dryRun: true, cancel, plan };

    const ts = nowStr();
    for (const it of items) {
      if (cancel) db.prepare('UPDATE transfer_batch_item SET no_flow=0, no_flow_note=NULL WHERE id=?').run(it.id);
      else db.prepare('UPDATE transfer_batch_item SET no_flow=1, no_flow_note=? WHERE id=?').run(b.note ? String(b.note).trim() : null, it.id);
    }
    logOperation(db, {
      operationType: cancel ? 'transfer_no_flow_cancel' : 'transfer_no_flow', objectType: 'transfer_item', objectId: ids.join(','),
      before: items, after: plan, operator: b.operator || 'web',
    });
    return { apply: true, dryRun: false, cancel, updated: items.length, plan, at: ts };
  });
}

/**
 * POST /api/transfer/link-docs —— 批次项回填 OA 单据并关联 NCC 凭证
 * 等价移植：transferVoucherService.js#linkDocs。扫描「已暂存成功（status='ok'）且有 draft_no」的
 * 批次明细，按 draft_no=fd_id 找到抓回来的 OA 单据，把 oa_doc_id 补齐；该明细若已生成过凭证草稿
 * （voucher_draft_id），顺手把草稿的 oa_id/oa_ids 补上，草稿若已同步到本地 NCC 凭证
 * （ncc_pk_voucher → ncc_voucher），再建 oa_voucher_relation 关联。
 *
 * 与 2.1 的差异：2.1 关联后立即调 statusService.recalc({apply:true})做收尾重算；这里改调 3.0 已审计
 * 接通的 backend/localwrite/sync.js#recalc（阶段A+B+C，同一套状态重算语义），仅 require 使用，不修改
 * 该文件。失败按 2.1 原样吞掉（try/catch，不影响关联本身——关联是业务事实，重算是派生状态）。
 */
const RULE_VERSION = 'transfer_link_docs_v1';

function linkDocs({ body }) {
  const b = body || {};
  const apply = b.apply === true;

  // 注意：sync.js#recalc 自己会开一条独立的 write:true 连接并 BEGIN IMMEDIATE——不能在本函数的
  // withWriteTx 事务内部调用它（同进程两个连接同时持写锁，SQLite 会卡死/报 database is locked）。
  // 所以先让 withWriteTx 提交并关闭连接，拿到结果后再在事务外调用 recalc。
  const txResult = withWriteTx((db) => {
    const rows = db.prepare(`SELECT i.id,i.batch_id,i.project,i.project_label,i.amount_cents,i.draft_no,
        i.oa_doc_id,i.voucher_draft_id,b.issue_date
      FROM transfer_batch_item i JOIN transfer_batch b ON b.id=i.batch_id
      WHERE i.draft_no IS NOT NULL AND i.status='ok'`).all();
    const out = { scanned: rows.length, docLinked: [], voucherLinked: [], pendingVoucher: [], missingDoc: [] };

    for (const it of rows) {
      const doc = db.prepare('SELECT id,doc_no,title,processing_status FROM oa_document WHERE fd_id=?').get(String(it.draft_no));
      if (!doc) { out.missingDoc.push({ itemId: it.id, summary: it.project_label }); continue; }
      if (Number(it.oa_doc_id) !== Number(doc.id)) {
        out.docLinked.push({ itemId: it.id, docId: doc.id, docNo: doc.doc_no, summary: it.project_label });
        if (apply) db.prepare('UPDATE transfer_batch_item SET oa_doc_id=? WHERE id=?').run(doc.id, it.id);
      }
      if (!it.voucher_draft_id) continue;
      const d = db.prepare('SELECT * FROM voucher_draft WHERE id=?').get(it.voucher_draft_id);
      if (!d) continue;
      if (!d.oa_id || !d.oa_ids) {
        if (apply) db.prepare('UPDATE voucher_draft SET oa_id=COALESCE(oa_id,?), oa_ids=?, updated_at=? WHERE id=?')
          .run(doc.id, JSON.stringify([doc.id]), nowStr(), d.id);
      }
      if (!d.ncc_pk_voucher) { out.pendingVoucher.push({ itemId: it.id, draftNo: d.draft_no, docNo: doc.doc_no }); continue; }
      const v = db.prepare('SELECT id,book,period,voucher_no FROM ncc_voucher WHERE pk_voucher=?').get(String(d.ncc_pk_voucher));
      if (!v) { out.pendingVoucher.push({ itemId: it.id, draftNo: d.draft_no, docNo: doc.doc_no, note: '凭证尚未同步到本地' }); continue; }
      const rel = db.prepare('SELECT id FROM oa_voucher_relation WHERE oa_id=? AND voucher_id=?').get(doc.id, v.id);
      if (!rel) {
        out.voucherLinked.push({ itemId: it.id, docNo: doc.doc_no, voucherId: v.id, voucherNo: `${v.period}期${v.voucher_no}号` });
        if (apply) {
          const ts = nowStr();
          db.prepare(`INSERT INTO oa_voucher_relation
              (oa_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,confirmed_by,confirmed_at,
               allocation_cents,allocation_mode,created_at,updated_at)
              VALUES (?,?,'transfer',100,'transfer_draft',?,1,'transfer',?,?, 'full', ?,?)`)
            .run(doc.id, v.id, RULE_VERSION, ts, Number(it.amount_cents || 0) || null, ts, ts);
        }
      }
    }

    if (apply && (out.docLinked.length || out.voucherLinked.length)) {
      logOperation(db, {
        operationType: 'transfer_link_docs', objectType: 'transfer_batch_item',
        objectId: rows.map(r => r.id).join(','), before: null, after: out, operator: b.operator || 'web',
      });
    }
    return { apply, dryRun: !apply, ...out };
  });

  if (apply && (txResult.docLinked.length || txResult.voucherLinked.length)) {
    try {
      const sync = require('./sync');
      txResult.recalc = sync.recalc({ apply: true, docIds: [...new Set(txResult.docLinked.map(x => x.docId))] });
    } catch (e) { txResult.recalcError = e.message; /* 状态重算失败不影响关联本身 */ }
  }
  return txResult;
}

module.exports = { override, manual, manualRemove, noFlow, linkDocs };
