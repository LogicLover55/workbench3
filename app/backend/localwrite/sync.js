'use strict';
/**
 * sync.recalc 落库实现（阶段 A + B + C）—— 2026-12-02 按用户任务书实现
 *
 * 等价移植对象：legacy/v2_workbench2/backend/services/statusService.js#recalc（及其调用的
 * linkSyncService.syncAll、invoiceRepo.refreshDeductionStatus、orphanTicketExceptions、
 * resolveGone、auditRepo.upsertException）。调研见 reports/sync_recalc_调研_20261202.md。
 *
 * 范围（任务书 §1）：
 *   阶段 A —— 状态机本体落库：oa_document 四字段 + oa_status_history 流水（计算复用
 *              backend/app/queries/statusModel.js，本文件只补"写"）
 *   阶段 B —— 关联自愈（invoice_voucher_relation）+ 抵扣状态刷新（invoice.deduction_status）
 *   阶段 C —— 异常中心 upsert + 自动关闭 + 全局孤儿票扫描（oa_doc_not_found）
 *   阶段 D —— 不做：不提供"不传 docIds 就全量重算"的模式，缺 docIds 直接拒绝。
 *
 * 审计口径（任务书 §2.3 用户裁决）：只写 oa_status_history，**不写 operation_log**。
 * 这是与 3.0 其他 9 个本地写接口不同的刻意差异，不要"顺带统一"。
 *
 * ── 两处必须知道的事务边界（与任务书 §2.2 的偏差，已在实现报告中单列） ──
 *   任务书要求 A+B+C 全部写入落在同一个事务。实现上做不到"同一事务内还对写结果重新计算"：
 *   状态计算（statusModel）走的是**独立只读连接**，SQLite 只读连接看不到写连接未提交的改动。
 *   若把 B 和 A/C 塞进同一事务，状态就会基于"自愈前的旧关系"计算，反而产生错误判定
 *   （writeback.required 会漏判，2.1 自己也是"先 syncAll 提交、再 buildContexts、再 tx 写状态"）。
 *   因此实际边界是：
 *     事务1 = 阶段 B（幂等对齐，可重复执行；失败则整体回滚、后续不执行）
 *     事务2 = 阶段 A + 阶段 C（状态/历史/异常/关闭，严格原子）
 *   B 阶段只做"关系与派生字段对齐"，重复执行结果相同，不是半成品业务结论。
 *
 * ── 与 2.1 的其它差异（均已在报告里记录，供审计核对） ──
 *   1. 关联自愈只对"本次 docIds 关联到的凭证"执行（2.1 的 syncAll 是全库 485 张凭证）。
 *      任务书 §0.2 要求"只支持按 docIds 增量"，全库扫描会改到范围外凭证。
 *   2. 抵扣状态刷新照抄 2.1 的两条全表 UPDATE（派生字段、幂等）；它本就是票级属性，
 *      按单据限定反而会漏掉"票挂在范围外单据"的情况。
 *   3. 孤儿票扫描的 OA 已办快照只读 3.0 的 data/v21_snapshot/oa_myflow.json，
 *      未移植 2.1 的 v1 oa_done.json 兜底（3.0 已不依赖 v1 目录）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { withWriteTx, now, err, cfg } = require('./_core');
const dbm = require('../repo/db');
const sm = require('../app/queries/statusModel');
const subjRole = require('../domain/rules/subjectRole');

const VERSION = 'sync-recalc-v3';
const RESOLVE_NOTE = 'auto: 条件已消除（状态重算）';
const DEFAULT_DEDUCTIBLE = ['01', '04', '08', '10', '31', '51', '61', '88', 'M0'];

// ────────────────────────────── 公共小工具 ──────────────────────────────

/** 接受 docIds 或兼容 2.1/3.0 路由参数名 oaIds；非法值直接拒绝（不静默跳过） */
function normalizeIds(src) {
  const arr = Array.isArray(src) ? src : [];
  const out = [];
  for (const v of arr) {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw err('PARAM_INVALID', `docIds 含非法值：${JSON.stringify(v)}`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** 每个 id 必须存在且 business_scope='in_scope'；有任何问题整体拒绝并列出（任务书 §2.4 保守方向） */
function assertInScope(db, ids) {
  const ph = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, doc_no, business_scope FROM oa_document WHERE id IN (${ph})`).all(...ids);
  const found = new Map(rows.map(r => [Number(r.id), r]));
  const missing = ids.filter(i => !found.has(i));
  const outScope = rows.filter(r => r.business_scope !== 'in_scope');
  if (!missing.length && !outScope.length) return;
  const parts = [];
  if (missing.length) parts.push(`不存在：${missing.join(',')}`);
  if (outScope.length) parts.push(`不在本期范围：${outScope.map(r => `${r.id}(${r.doc_no})`).join(',')}`);
  throw err('PARAM_INVALID', `docIds 校验失败——${parts.join('；')}。本接口只重算 in_scope 单据，不静默跳过`, { blockers: parts });
}

function countStat(list) {
  const stat = { docs: list.length, changed: 0, unchanged: 0, byStatus: {}, transitions: [], closed: 0 };
  for (const c of list) {
    const st = c.status.status;
    stat.byStatus[st] = (stat.byStatus[st] || 0) + 1;
    if (c.closure && c.closure.closed) stat.closed++;
    if (c.oa.prevStatus === st) { stat.unchanged++; continue; }
    stat.changed++;
    if (stat.transitions.length < 20) {
      stat.transitions.push({ docNo: c.oa.docNo, from: c.oa.prevStatus, to: st, next: c.status.nextAction });
    }
  }
  return stat;
}

// ────────────────────────────── 阶段 A：状态机本体 ──────────────────────────────

function applyStatus(db, list, ts, stat) {
  const upStatus = db.prepare('UPDATE oa_document SET processing_status=?, next_action=?, updated_at=? WHERE id=?');
  const upNext = db.prepare('UPDATE oa_document SET next_action=?, updated_at=? WHERE id=?');
  const insHist = db.prepare(`INSERT INTO oa_status_history (oa_id,from_status,to_status,reason_json,at)
     VALUES (?,?,?,?,?)`);
  // needs_invoice_final 非空 = 有人工结论，自动字段一律不回写（任务书/2.1 的原条件，不能去掉）
  const upAuto = db.prepare('UPDATE oa_document SET needs_invoice_auto=? WHERE id=? AND needs_invoice_final IS NULL');
  const upMissing = db.prepare('UPDATE oa_document SET missing_action=? WHERE id=? AND needs_invoice_final IS NULL');

  let nextActionChanged = 0;
  for (const c of list) {
    const st = c.status.status;
    const nextChanged = (c.oa.prevNextAction || null) !== (c.status.nextAction || null);
    if (c.oa.prevStatus !== st) {
      upStatus.run(st, c.status.nextAction, ts, c.oa.id);
      insHist.run(c.oa.id, c.oa.prevStatus, st, JSON.stringify({
        nextAction: c.status.nextAction, blockers: c.status.blockers,
        ruleVersion: c.status.version, closureFailed: (c.closure && c.closure.failed) || [],
      }), ts);
    } else if (nextChanged) {
      upNext.run(c.status.nextAction, ts, c.oa.id);
      nextActionChanged++;
    }
    // 需票判定结果回写（只动自动字段）
    if (c.needJudge && c.needJudge.source === 'type') {
      upAuto.run(c.needJudge.need ? 1 : 0, c.oa.id);
    }
    if (c.needJudge && c.needJudge.need === true && c.needJudge.action) {
      upMissing.run(c.needJudge.action, c.oa.id);
    }
  }
  stat.nextActionChanged = nextActionChanged;
  return stat;
}

// ────────────────────────────── 阶段 B1：关联自愈 ──────────────────────────────

/**
 * 单张凭证的"凭证↔发票"关系对齐，逐字照抄 2.1 linkSyncService.sync()：
 *   凭证的发票集合 ≡ 该凭证所有已挂单据的发票集合
 *   新增 relation_source='oa_link'；删除只删 oa_link（不需要发票的凭证连 inherit_v1 一起清），manual 永不动
 */
function syncOneVoucher(db, voucherId, ts, R, stat) {
  const lines = db.prepare(`SELECT subject_path, subject_code, subject_name, debit_cents, credit_cents
    FROM ncc_voucher_line WHERE voucher_id=?`).all(voucherId);
  const role = lines.length ? subjRole.voucherRole(lines, R) : null;   // 无分录=判不出，保持原行为
  const skipInvoice = !!(role && role.needInvoice === false);

  // 2026-12-16 后续补票（invoice_short_deferred）：同一单据多张凭证分次入账，
  //   每张凭证的发票集合只认 draft_write 实际挂上的票；不能把该单全部发票自动灌给每张凭证
  //   （否则新到票一上传就被挂到上一轮旧凭证，下一轮补差生成会把新票误判为已入账）。
  const want = skipInvoice ? [] : db.prepare(`SELECT DISTINCT r.invoice_id AS id
    FROM oa_voucher_relation ovr
    JOIN oa_invoice_relation r ON r.oa_id = ovr.oa_id
    WHERE ovr.voucher_id = ?
      AND NOT EXISTS (SELECT 1 FROM manual_decision md
        WHERE md.object_type='oa' AND md.object_id=CAST(ovr.oa_id AS TEXT)
          AND md.decision_type='invoice_short_deferred')`).all(voucherId).map(x => Number(x.id));
  const haveRows = db.prepare('SELECT invoice_id, relation_source FROM invoice_voucher_relation WHERE voucher_id=?').all(voucherId);
  const wantSet = new Set(want);
  const haveSet = new Set(haveRows.map(x => Number(x.invoice_id)));

  const added = want.filter(x => !haveSet.has(x));
  const removable = skipInvoice ? ['oa_link', 'inherit_v1'] : ['oa_link'];
  const removedRows = haveRows
    .filter(x => !wantSet.has(Number(x.invoice_id)) && removable.includes(String(x.relation_source || '')))
    .map(x => ({ invoiceId: Number(x.invoice_id), source: String(x.relation_source || '') }));

  if (added.length) {
    const ins = db.prepare(`INSERT INTO invoice_voucher_relation
      (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,writeback_status,created_at,updated_at)
      VALUES (?,?,'oa_link',100,'link-sync',?,1,'pending',?,?)
      ON CONFLICT(invoice_id,voucher_id) DO NOTHING`);
    for (const invId of added) ins.run(invId, voucherId, VERSION, ts, ts);
  }
  if (removedRows.length) {
    const del = db.prepare('DELETE FROM invoice_voucher_relation WHERE invoice_id=? AND voucher_id=? AND relation_source=?');
    for (const r of removedRows) del.run(r.invoiceId, voucherId, r.source);
  }
  if (added.length || removedRows.length) {
    stat.touched++;
    stat.added += added.length;
    stat.removed += removedRows.length;
    if (stat.items.length < 50) stat.items.push({ voucherId, added: added.length, removed: removedRows.length, skipInvoice });
  }
  return { voucherId, added, removed: removedRows };
}

function syncVoucherRelations(db, list, ts, R) {
  const stat = { vouchers: 0, touched: 0, added: 0, removed: 0, items: [] };
  const ids = new Set();
  for (const c of list) for (const k of ((c.voucher && c.voucher.checks) || [])) ids.add(Number(k.voucherId));
  for (const vid of ids) { stat.vouchers++; syncOneVoucher(db, vid, ts, R, stat); }
  return stat;
}

// ────────────────────────────── 阶段 B2：抵扣状态刷新 ──────────────────────────────

/**
 * 票种回填（2026-12-27）：上传/附件建票时没带票种（invoice.invoice_type 为空），
 * 但易税明细行已有 inv_type（人工先在易税录入/采集过）→ 按同票号/易税 ID 抄回。
 * 只补空列，不覆盖已有票种；不碰抵扣/人工字段。
 * @returns {{updated:number, invoiceIds:number[]}}
 */
function backfillInvoiceTypesFromYishui(db, ts) {
  // 兼容测试里的最小表结构：有 yishui_id 才按易税 ID 兜底匹配，否则只按票号
  const cols = new Set(db.prepare('PRAGMA table_info(invoice)').all().map(c => String(c.name)));
  const lcols = new Set(db.prepare('PRAGMA table_info(yishui_invoice_line)').all().map(c => String(c.name)));
  if (!cols.has('invoice_type') || !lcols.has('inv_type') || !lcols.has('inv_no')) return { updated: 0, invoiceIds: [] };
  const hasY = cols.has('yishui_id');
  const link = hasY ? "(l.inv_no=i.invoice_no OR (IFNULL(i.yishui_id,'')<>'' AND l.source_invoice_id=i.yishui_id))" : 'l.inv_no=i.invoice_no';
  const cands = db.prepare(`SELECT i.id, i.invoice_no${hasY ? ', i.yishui_id' : ''} FROM invoice i
    WHERE IFNULL(i.invoice_type,'')=''
      AND EXISTS (SELECT 1 FROM yishui_invoice_line l
                   WHERE IFNULL(l.inv_type,'')<>'' AND ${link})`).all();
  if (!cands.length) return { updated: 0, invoiceIds: [] };
  const q = hasY
    ? db.prepare(`SELECT inv_type FROM yishui_invoice_line l
         WHERE IFNULL(l.inv_type,'')<>''
           AND (l.inv_no=? OR (IFNULL(?,'')<>'' AND l.source_invoice_id=?))
         ORDER BY l.id DESC LIMIT 1`)
    : db.prepare(`SELECT inv_type FROM yishui_invoice_line l
         WHERE IFNULL(l.inv_type,'')<>'' AND l.inv_no=?
         ORDER BY l.id DESC LIMIT 1`);
  const upd = db.prepare(`UPDATE invoice SET invoice_type=?, updated_at=? WHERE id=? AND IFNULL(invoice_type,'')=''`);
  let updated = 0;
  const invoiceIds = [];
  for (const c of cands) {
    const r = hasY ? q.get(c.invoice_no, c.yishui_id || '', c.yishui_id || '') : q.get(c.invoice_no);
    const t = r && r.inv_type != null ? String(r.inv_type) : '';
    if (!t) continue;
    if (Number(upd.run(t, ts, c.id).changes || 0) > 0) { updated++; invoiceIds.push(Number(c.id)); }
  }
  return { updated, invoiceIds };
}

/**
 * 易税明细行已给出抵扣额 → 抄回 invoice.deductible_cents（2026-12-25 用户裁决）
 *
 * 场景：票先在易税人工录入 / 计算抵扣 / 提交 / 验收（甚至已认证），工作台后补上传。
 * 这时的票已不在「01/05 待提交」，deduction_auto 的候选（只向 01/05 票提 deduction）和
 * 易税池回填（applyPoolRow 只扫池内票）都补不到它，invoice.deductible_cents 永远 NULL → 卡「缺抵扣额」。
 * 其实 yishui_invoice_line 上易税已经给了 deduction_cents —— 纯本地抄写，不调易税、不改易税状态，
 * 与 R-01「抵扣额只取易税结果」不冲突（值仍是易税回读值，不按税率自算）。
 * 只补 deductible_cents IS NULL 且未人工核对（confirmed）的票；多行取 id 最大的非空值。
 * @returns {{updated:number, invoiceIds:number[]}}
 */
function backfillDeductibleFromYishuiLines(db, ts) {
  const cands = db.prepare(`SELECT i.id FROM invoice i
    WHERE i.deductible_cents IS NULL
      AND i.deduction_status<>'confirmed'
      AND EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.deduction_cents IS NOT NULL)`).all();
  if (!cands.length) return { updated: 0, invoiceIds: [] };
  const upd = db.prepare(`UPDATE invoice SET deductible_cents=(
      SELECT l.deduction_cents FROM yishui_invoice_line l
       WHERE l.inv_no=invoice.invoice_no AND l.deduction_cents IS NOT NULL
       ORDER BY l.id DESC LIMIT 1),
      updated_at=?
    WHERE id=? AND deductible_cents IS NULL`);
  let updated = 0;
  const invoiceIds = [];
  for (const c of cands) {
    if (Number(upd.run(ts, c.id).changes || 0) > 0) { updated++; invoiceIds.push(Number(c.id)); }
  }
  return { updated, invoiceIds };
}

/** 逐字照抄 2.1 invoiceRepo.refreshDeductionStatus：两条全表 UPDATE，派生字段、幂等
 *  注：不可抵扣票种（deduction.json#nonDeductibleTypes，32/T0/95/04/10）永远是 pending ——
 *  invoice.deduction_status 的 CHECK 只有 pending/confirmed/missing，写不进「不适用」，
 *  且 2.1 同列同值（不做单边改数）。口径一律以 domain/rules/deduction.js 为准，
 *  读模型另给 deductionClass / deductionRequired，不要用本列判「易税是否完成」。 */
function refreshDeductionStatus(db, ts, R) {
  // 2026-12-27：先补票种（空票种会导致 invoice_type_unregistered），再抄易税已有抵扣额
  const tf = backfillInvoiceTypesFromYishui(db, ts);
  // 2026-12-25：先抄易税已有抵扣额再判缺 —— 否则「易税已给值、票面 NULL」的票会被误判 missing
  const bf = backfillDeductibleFromYishuiLines(db, ts);
  const types = (R.deduction && R.deduction.deductibleTypes) || DEFAULT_DEDUCTIBLE;
  const list = types.map(t => `'${String(t).replace(/'/g, "''")}'`).join(',');
  const miss = db.prepare(`UPDATE invoice SET deduction_status='missing', updated_at=?
    WHERE deduction_status<>'confirmed'
      AND collection_status='collected'
      AND IFNULL(tax_cents,0)>0
      AND IFNULL(deductible_cents,0)=0
      AND invoice_type IN (${list})`).run(ts);
  const pen = db.prepare(`UPDATE invoice SET deduction_status='pending', updated_at=?
    WHERE deduction_status<>'confirmed'
      AND NOT (collection_status='collected' AND IFNULL(tax_cents,0)>0
               AND IFNULL(deductible_cents,0)=0 AND invoice_type IN (${list}))`).run(ts);
  return { missing: Number(miss.changes || 0), pending: Number(pen.changes || 0), backfilled: bf.updated, typesBackfilled: tf.updated };
}

// ────────────────────────────── 阶段 C：异常中心 ──────────────────────────────

/** 逐字照抄 2.1 auditRepo.upsertException（按 dedupe_key 幂等；resolved/ignored 视为人工处置，不再复活） */
function upsertException(db, { type, objectType, objectId, reason, recommendedAction = null }) {
  const dk = `${type}|${objectType}|${objectId}`;
  const ex = db.prepare('SELECT id,status,reason,recommended_action FROM exception_item WHERE dedupe_key=?').get(dk);
  if (ex) {
    if (ex.status === 'resolved' || ex.status === 'ignored') return { id: ex.id, action: 'kept' };
    if (ex.reason === reason && ex.recommended_action === recommendedAction) return { id: ex.id, action: 'unchanged' };
    db.prepare('UPDATE exception_item SET reason=?, recommended_action=? WHERE id=?').run(reason, recommendedAction, ex.id);
    return { id: ex.id, action: 'updated' };
  }
  const r = db.prepare(`INSERT INTO exception_item
    (exception_type,object_type,object_id,reason,status,recommended_action,dedupe_key,created_at)
    VALUES (?,?,?,?,'open',?,?,?)`).run(type, objectType, String(objectId), reason, recommendedAction, dk, now());
  return { id: Number(r.lastInsertRowid), action: 'created' };
}

/** OA 已办快照里的单据号集合（对应 2.1 statusService.oaDoneDocNos，只读 3.0 自己的快照） */
let _oaDone = null;
function oaDoneDocNos() {
  if (_oaDone) return _oaDone;
  const nums = new Set();
  try {
    const f = path.join(cfg().root, 'data', 'v21_snapshot', 'oa_myflow.json');
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const r of j.rows || []) {
        const no = String(r.docNo || '').trim();
        if (no) nums.add(no);
      }
    }
  } catch (e) { /* 读不到就当空集：异常仍会报，只是文案退化为通用口径（与 2.1 一致） */ }
  _oaDone = nums;
  return _oaDone;
}

/**
 * 全局孤儿票扫描，逐字照抄 2.1 statusService.orphanTicketExceptions：
 * 易税票上写了报账单号、OA 里查不到这张单 → 按单据遍历永远扫不到，只能全库扫一次。
 * 在途宽限：单号里的 YYYYMM 距现在 ≤ graceMonths 个月视为在途，不报。
 */
function orphanTicketExceptions(db, R) {
  const conf = ((R.exceptions || {}).oaDocNotFound) || {};
  const grace = Number(conf.graceMonths == null ? 1 : conf.graceMonths);
  const d = new Date();
  const nowIdx = d.getFullYear() * 12 + d.getMonth();
  const rows = db.prepare(`SELECT l.inv_no, l.keep_no
      FROM yishui_invoice_line l
     WHERE IFNULL(l.keep_no,'') <> ''
       AND NOT EXISTS (SELECT 1 FROM oa_document x WHERE x.doc_no = l.keep_no)
     GROUP BY l.inv_no, l.keep_no`).all();
  const oaDocs = oaDoneDocNos();
  const out = [];
  for (const r of rows) {
    const m = String(r.keep_no).match(/(20\d{2})(0[1-9]|1[0-2])\d{3,}/);
    if (!m) continue;
    const gap = nowIdx - (Number(m[1]) * 12 + (Number(m[2]) - 1));
    if (!(gap > grace)) continue;
    const inOa = oaDocs.has(String(r.keep_no).trim());
    out.push({
      type: 'oa_doc_not_found', objectType: 'invoice', objectId: r.inv_no,
      reason: inOa
        ? `票上写的报账单号 ${r.keep_no} 在 OA 已办里**有**，但没进工作台（单据 ${m[1]}-${m[2]}，已过 ${gap} 个月）——项目归属判不出（标题只写部门、表单「成本归集部门」未采集），被当作范围外丢弃`
        : `票上写的报账单号 ${r.keep_no} 在 OA 已办里查不到（单据 ${m[1]}-${m[2]}，已过 ${gap} 个月），可能未办结或已撤回`,
      action: inOa
        ? '重抓该单表单（oa_form_fetch.js --fd=…）后重新同步；核对「成本归集部门」是否是本项目'
        : '到 OA 查该单状态，办结后重新同步',
    });
  }
  return out;
}

/** 本次处理范围内的对象集合（照抄 2.1 scopeSets） */
function scopeSets(list, orphans = []) {
  const sets = { derived: new Set(), byKey: new Map(), oa: new Set(), invoice: new Set(), voucher: new Set(), attachment: new Set() };
  for (const c of list) {
    sets.oa.add(String(c.oa.id));
    for (const i of c.invoices) sets.invoice.add(i.invoiceNo);
    for (const a of c.attachments || []) sets.attachment.add(String(a.id));
    for (const v of ((c.voucher && c.voucher.checks) || [])) sets.voucher.add(String(v.voucherId));
    for (const e of c.exceptions || []) {
      const k = `${e.type}|${e.objectType}|${e.objectId}`;
      sets.derived.add(k);
      sets.byKey.set(k, e);
    }
  }
  // 全局扫描出来的孤儿票不挂任何单据，必须进 derived，否则刚建就会被 resolveGone 关掉
  for (const e of orphans) {
    const k = `${e.type}|${e.objectType}|${e.objectId}`;
    sets.derived.add(k);
    sets.byKey.set(k, e);
  }
  return sets;
}

/** 照抄 2.1 inScopeOf */
function inScopeOf(db, o, sets) {
  if (o.exception_type === 'oa_doc_not_found') return true;
  if (o.object_type === 'invoice' && !sets.invoice.has(o.object_id)) {
    return !db.prepare('SELECT 1 AS x FROM invoice WHERE invoice_no=? LIMIT 1').get(o.object_id);
  }
  return (o.object_type === 'oa' && sets.oa.has(o.object_id))
    || (o.object_type === 'invoice' && sets.invoice.has(o.object_id))
    || (o.object_type === 'voucher' && sets.voucher.has(o.object_id))
    || (o.object_type === 'attachment' && sets.attachment.has(o.object_id));
}

const INVOICE_COND = {
  deduction_missing: inv => String(inv.deduction_status || '') === 'missing',
  deduction_mismatch: inv => inv.deductible_cents != null && Number(inv.tax_cents || 0) > 0
    && Number(inv.deductible_cents) - Number(inv.tax_cents) > 2,
};

function invoiceConditionGone(db, o) {
  const fn = INVOICE_COND[o.exception_type];
  if (!fn || o.object_type !== 'invoice') return null;
  const inv = db.prepare('SELECT deduction_status, deductible_cents, tax_cents FROM invoice WHERE invoice_no=?').get(o.object_id);
  if (!inv) return null;
  return !fn(inv);
}

/** 应当自动关闭的异常（条件已消失且对象在本次范围内），照抄 2.1 goneExceptions */
function goneExceptions(db, list, orphans, R) {
  const derivable = R.exceptions.derivable;
  const sets = scopeSets(list, orphans);
  const ph = derivable.map(() => '?').join(',');
  const open = db.prepare(`SELECT id,exception_type,object_type,object_id FROM exception_item
    WHERE status IN ('open','handling') AND exception_type IN (${ph})`).all(...derivable);
  return open.filter(o => {
    const key = `${o.exception_type}|${o.object_type}|${o.object_id}`;
    if (sets.derived.has(key)) return false;
    const gone = invoiceConditionGone(db, o);
    if (gone === true) return true;
    return inScopeOf(db, o, sets);
  });
}

function resolveGone(db, list, orphans, ts, R) {
  const gone = goneExceptions(db, list, orphans, R);
  const upd = db.prepare('UPDATE exception_item SET status=\'resolved\', resolved_at=?, resolution_note=? WHERE id=?');
  for (const o of gone) upd.run(ts, RESOLVE_NOTE, o.id);
  return gone.length;
}

/**
 * 2026-12-17：统一过期异常清理（按当前库事实复核存量异常，条件已不成立的自动关闭）。
 * 与 goneExceptions 的区别：不依赖「对象还在本次范围集合」（OCR 成功后附件从 failed 集合消失、
 * 附件被删除、项目移出账簿白名单都会让旧逻辑永远关不掉），也不限于 derivable 类型。
 * 只处理能客观判定“条件已消失”的类型；业务判断类（invoice_short / amount_mismatch 等）绝不自动关。
 */
const STALE_TYPES = ['ocr_failed', 'invoice_line_vanished', 'yishui_pool_missing', 'invoice_date_conflict', 'invoice_no_is_amount', 'invoice_not_in_yishui', 'oa_doc_not_found', 'invoice_type_unregistered'];
const STALE_NOTES = {
  ocr_failed: 'auto: 条件已消失（OCR 已不再失败或附件已不存在）',
  invoice_line_vanished: 'auto: 条件已消失（本地票已删除或属于非当前账簿项目）',
  yishui_pool_missing: 'auto: 条件已消失（易税明细已无该票或发票池已有登记状态）',
  invoice_date_conflict: 'auto: 条件已消失（T0 形式发票占位票号不适用）',
  invoice_no_is_amount: 'auto: 条件已消失（T0 形式发票占位票号不适用）',
  invoice_not_in_yishui: 'auto: 条件已消失（票已采集到易税）',
  oa_doc_not_found: 'auto: 条件已消失（OA 已有该单或易税已无该票）',
  invoice_type_unregistered: 'auto: 条件已消失（票种已登记抵扣口径）',
};

/** 判定结果：resolved=条件消失/业务已闭环；ignored=误报（非发票附件等） */
function autoClose(st, note) { return { st, note }; }
const RESOLVED = note => autoClose('resolved', note);
const IGNORED = note => autoClose('ignored', note);

/** 返回 { st, note }（应当自动关闭）或 null（仍成立，保持原状） */
function staleNoteOf(db, o, allowedProIds, R) {
  const t = o.exception_type;
  const obj = String(o.object_id == null ? '' : o.object_id).trim();
  if (t === 'ocr_failed') {
    if (o.object_type !== 'attachment') return null;
    const a = db.prepare('SELECT ocr_status, oa_id, file_name FROM oa_attachment WHERE id=?').get(Number(o.object_id));
    if (!a || a.ocr_status !== 'failed') return RESOLVED(STALE_NOTES[t]);
    // 规则1（2026-12-17）：所属单据已闭环且已挂发票 → 识别失败不影响业务，忽略
    if (a.oa_id) {
      const doc = db.prepare('SELECT id, doc_no, processing_status FROM oa_document WHERE id=?').get(a.oa_id);
      if (doc && doc.processing_status === 'closed'
        && db.prepare('SELECT 1 AS x FROM oa_invoice_relation WHERE oa_id=? LIMIT 1').get(a.oa_id)) {
        return IGNORED(`auto: 单据 ${doc.doc_no} 已闭环且已挂发票，附件识别失败不影响业务`);
      }
    }
    // 规则2（2026-12-17）：附件名按 attach-non-invoice.json 判为非发票 → 忽略
    try {
      const { _internals: ag } = require('./oa_attach_grab');
      const j = ag.invoiceJudge()(a.file_name);
      if (!j.isInvoice) return IGNORED(`auto: 非发票附件（${j.why}），不参与发票识别`);
    } catch (e) { /* 判定不可用时保持未决 */ }
    return null;
  }
  if (t === 'invoice_line_vanished') {
    if (o.object_type !== 'invoice') return null;
    const inv = db.prepare('SELECT id, invoice_type, source_type FROM invoice WHERE invoice_no=? LIMIT 1').get(obj);
    if (!inv) return RESOLVED(STALE_NOTES[t]);
    // 规则3（2026-12-17）：手工 T0 孤儿票（无单据关联、无有效凭证关联）且易税已无此票 → 已解决
    if (String(inv.invoice_type || '') === 'T0' && String(inv.source_type || '') === 'manual') {
      const docRel = db.prepare('SELECT 1 AS x FROM oa_invoice_relation WHERE invoice_id=? LIMIT 1').get(inv.id);
      const vRel = db.prepare(`SELECT 1 AS x FROM invoice_voucher_relation r
        JOIN ncc_voucher v ON v.id=r.voucher_id WHERE r.invoice_id=? AND v.vanished_at IS NULL LIMIT 1`).get(inv.id);
      if (!docRel && !vRel) return RESOLVED('auto: 孤儿手工 T0 票（无单据关联、无有效凭证关联），易税已无此票');
    }
    const rows = db.prepare('SELECT DISTINCT pro_id FROM yishui_invoice_line WHERE inv_no=?').all(obj);
    if (rows.length && rows.every(r => !allowedProIds.has(String(r.pro_id == null ? '' : r.pro_id)))) return RESOLVED(STALE_NOTES[t]);
    return null;
  }
  if (t === 'yishui_pool_missing') {
    if (o.object_type !== 'invoice') return null;
    const line = db.prepare('SELECT 1 AS x FROM yishui_invoice_line WHERE inv_no=? OR keep_no=? LIMIT 1').get(obj, obj);
    if (!line) return RESOLVED(STALE_NOTES[t]);
    const pool = db.prepare('SELECT register_status FROM yishui_invoice WHERE invoice_no=?').get(obj);
    if (pool && String(pool.register_status || '').trim() !== '') return RESOLVED(STALE_NOTES[t]);
    return null;
  }
  if (t === 'invoice_date_conflict' || t === 'invoice_no_is_amount') {
    if (o.object_type !== 'invoice') return null;
    const key = obj.replace(/^T0:/, '');
    const lines = db.prepare('SELECT inv_type FROM yishui_invoice_line WHERE inv_no=?').all(key);
    if (!lines.length) return RESOLVED(STALE_NOTES[t]);
    return lines.every(l => String(l.inv_type || '') === 'T0') ? RESOLVED(STALE_NOTES[t]) : null;
  }
  if (t === 'invoice_not_in_yishui') {
    if (o.object_type !== 'invoice') return null;
    const inv = db.prepare('SELECT source_type, collection_status, yishui_id FROM invoice WHERE invoice_no=?').get(obj);
    if (!inv) return RESOLVED(STALE_NOTES[t]);
    if (inv.source_type === 'yishui' || inv.collection_status === 'collected' || String(inv.yishui_id || '') !== '') return RESOLVED(STALE_NOTES[t]);
    return null;
  }
  if (t === 'oa_doc_not_found') {
    if (o.object_type !== 'invoice') return null;
    const rows = db.prepare("SELECT DISTINCT keep_no FROM yishui_invoice_line WHERE inv_no=? AND IFNULL(keep_no,'')<>''").all(obj);
    if (!rows.length) return RESOLVED(STALE_NOTES[t]);
    for (const r of rows) {
      if (db.prepare('SELECT 1 AS x FROM oa_document WHERE doc_no=? LIMIT 1').get(String(r.keep_no).trim())) return RESOLVED(STALE_NOTES[t]);
    }
    return null;
  }
  if (t === 'invoice_type_unregistered') {
    if (o.object_type !== 'invoice') return null;
    const inv = db.prepare('SELECT invoice_type FROM invoice WHERE invoice_no=? ORDER BY id LIMIT 1').get(obj);
    if (!inv) return RESOLVED('auto: 条件已消失（本地已无该票）');
    const rules = R || (cfg().rules || {});
    const cls = require('../domain/rules/deduction').classOf(inv.invoice_type, rules);
    if (cls !== 'unregistered') return RESOLVED(`auto: 票种已登记抵扣口径（${String(inv.invoice_type || '')}）`);
    return null;
  }
  return null;
}

function resolveStaleExceptions(db, ts) {
  const conf = cfg();
  const books = ((conf.books && conf.books.books) || []).filter(b => b.inScope !== false);
  const allowedProIds = new Set(books.map(b => String((b.yishui || {}).proId || '')).filter(Boolean));
  const ph = STALE_TYPES.map(() => '?').join(',');
  const open = db.prepare(`SELECT id, exception_type, object_type, object_id FROM exception_item
    WHERE status IN ('open','handling') AND exception_type IN (${ph}) ORDER BY id`).all(...STALE_TYPES);
  const upd = db.prepare('UPDATE exception_item SET status=?, resolved_at=?, resolution_note=? WHERE id=?');
  let n = 0;
  for (const o of open) {
    const r = staleNoteOf(db, o, allowedProIds, conf.rules);
    if (!r) continue;
    upd.run(r.st, ts, r.note, o.id);
    n++;
  }
  return n;
}

/** 独立入口：不改单据状态，只按当前库事实清理过期异常（每日同步无重算时也要跑） */
function cleanupStaleExceptions() {
  const ts = now();
  return withWriteTx(db => {
    // 2026-12-27：先补空票种再清理，否则 invoice_type_unregistered 仍会被旧空票种卡住
    backfillInvoiceTypesFromYishui(db, ts);
    return resolveStaleExceptions(db, ts);
  });
}

/** 预演：只统计异常增减不写库（照抄 2.1 simulateExceptions，口径与写入路径一致） */
function simulateExceptions(db, list, R) {
  const orphans = orphanTicketExceptions(db, R);
  const sets = scopeSets(list, orphans);
  const derivable = R.exceptions.derivable;
  const ph = derivable.map(() => '?').join(',');
  const open = db.prepare(`SELECT exception_type,object_type,object_id,reason,recommended_action
    FROM exception_item WHERE status IN ('open','handling') AND exception_type IN (${ph})`).all(...derivable);
  const existing = new Map(open.map(o => [`${o.exception_type}|${o.object_type}|${o.object_id}`, o]));
  let created = 0, updated = 0;
  for (const [k, e] of sets.byKey) {
    const o = existing.get(k);
    if (!o) { created++; continue; }
    if (o.reason !== e.reason || o.recommended_action !== e.action) updated++;
  }
  return { created, updated, resolved: goneExceptions(db, list, orphans, R).length, orphans: orphans.length };
}

// ────────────────────────────── 主流程 ──────────────────────────────

/**
 * 重算并落库
 * @param {{docIds?:number[], oaIds?:number[], apply?:boolean, resolveExceptions?:boolean}} opt
 */
function recalc(opt = {}) {
  const ids = normalizeIds(opt.docIds || opt.oaIds);
  if (!ids.length) {
    throw err('PARAM_INVALID', '必须提供 docIds（非空数组）。本接口不支持"不传 docIds 就全量重算"的模式（阶段 D 已排除）');
  }
  const R = cfg().rules;
  const apply = opt.apply === true;

  // 计算在事务外：statusModel 走只读连接，读到的是一致的已提交快照
  const list = sm.buildContexts({ docIds: ids }).list;
  const stat = countStat(list);

  if (!apply) {
    // 预演分支：补 2.1 recalc({apply:false}) 的 exceptions 预估（原 3.0 recalcPreview 缺这块）。
    // 预演只用只读连接，不开写事务（不能因为"看一眼"就拿写锁）。
    const db = dbm.open(cfg());
    try {
      assertInScope(db, ids);
      stat.exceptions = simulateExceptions(db, list, R);
      stat.apply = false; stat.docIds = ids; stat.version = VERSION;
      return stat;
    } finally {
      try { db.close(); } catch (e) { /* ignore */ }
    }
  }

  // ── 事务1：阶段 B（幂等对齐） ──
  const tsB = now();
  const b1 = withWriteTx(db => {
    assertInScope(db, ids);
    const links = syncVoucherRelations(db, list, tsB, R);
    const ded = refreshDeductionStatus(db, tsB, R);
    return { links, deduction: ded };
  });

  // 阶段 B 写入后，关系/抵扣已变；重算上下文（cached 按 data_version 失效，会读到新数据）
  const list2 = sm.buildContexts({ docIds: ids }).list;
  const stat2 = countStat(list2);

  // ── 事务2：阶段 A + 阶段 C（严格原子） ──
  const ts = now();
  const out = withWriteTx(db => {
    assertInScope(db, ids);
    applyStatus(db, list2, ts, stat2);

    const exc = { created: 0, updated: 0, resolved: 0 };
    for (const c of list2) {
      for (const e of c.exceptions || []) {
        const r = upsertException(db, {
          type: e.type, objectType: e.objectType, objectId: e.objectId,
          reason: e.reason, recommendedAction: e.action,
        });
        if (r.action === 'created') exc.created++;
        else if (r.action === 'updated') exc.updated++;
      }
    }
    // 全局孤儿票（唯一允许不按 docIds 扫描的逻辑，任务书 §1 阶段 C）
    const orphans = orphanTicketExceptions(db, R);
    for (const e of orphans) {
      const r = upsertException(db, {
        type: e.type, objectType: e.objectType, objectId: e.objectId,
        reason: e.reason, recommendedAction: e.action,
      });
      if (r.action === 'created') exc.created++;
      else if (r.action === 'updated') exc.updated++;
    }
    if (opt.resolveExceptions !== false) {
      exc.resolved = resolveGone(db, list2, orphans, ts, R);
      exc.stale = resolveStaleExceptions(db, ts);
    }
    return exc;
  });

  return Object.assign(stat2, {
    apply: true, docIds: ids, version: VERSION,
    exceptions: out,
    stageB: b1,
    stageNote: '阶段B（关联自愈/抵扣刷新）与阶段A+C（状态/历史/异常）分两个事务：B 幂等可重入，A+C 严格原子。原因见文件头注释。',
  });
}

/**
 * 每日同步收尾钩子（任务书 §2.5）。
 * 2.1 的 controllers/sync.js#daily 在抓完数据后调 statusService.recalc({apply:true}) 做收尾；
 * 3.0 的 sync.daily 尚未实现（5 个有争议 key 之一）。将来实现时必须在其收尾处调用本函数，
 * 传入本次同步涉及的 docIds（不允许传空数组走全量，阶段 D 已排除全量模式）。
 */
function recalcAfterDailySync(docIds) {
  return recalc({ docIds: Array.isArray(docIds) ? docIds : [], apply: true, resolveExceptions: true });
}

module.exports = {
  recalc, recalcAfterDailySync, cleanupStaleExceptions, backfillDeductibleFromYishuiLines, backfillInvoiceTypesFromYishui,
  // 内部函数导出供测试/审计单独核验（不是对外接口）
  _internals: { normalizeIds, assertInScope, syncOneVoucher, refreshDeductionStatus, backfillDeductibleFromYishuiLines, backfillInvoiceTypesFromYishui, upsertException, orphanTicketExceptions, goneExceptions, simulateExceptions, resolveStaleExceptions, staleNoteOf, STALE_TYPES },
};
