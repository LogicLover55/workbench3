'use strict';
/**
 * pending.ignore / pending.judge —— 待判单据池的人工决定。
 * 等价移植：legacy/v2_workbench2/backend/services/pendingService.js#ignore / #judge。
 *
 * findRow(docNo) 复用 3.0 原生只读快照读取 app/queries/support/oaSnapshot.js#fetchDone({mode:'snapshot'})——
 * 这是纯本地文件读（data/v21_snapshot/oa_myflow.json），2.1 原版同样走 snapshot 模式（不抓取、不连 OA），
 * 与"只改 3.0 自己的 SQLite 业务表，不连外部系统"的范围要求一致。
 *
 * 范围说明（部分完成，已记入调研报告，供用户核实）：
 *   judge() 在 2.1 里除了写 oa_pending_decision，还会紧接着跑 normalizeOaRows 把这张单
 *   insert/update 进 oa_document（oaRepo.upsertDocs）、按易税报账单号自动建票据关系
 *   （invoiceRepo.linkOaInvoice），再触发状态重算。这三步依赖的管线较大且与"状态重算引擎"
 *   （sync.recalc 争议点）部分重叠，本次只落地"记录判定"本身（oa_pending_decision 写入，
 *   待判单据池页面据此立即显示"已判定/已忽略"——这是这两个接口最主要的可观察效果），
 *   不做后续的自动入库单据表与自动建票关系。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

function findRow(docNo) {
  const oaFetcher = require('../app/queries/support/oaSnapshot');
  const done = oaFetcher.fetchDone({ mode: 'snapshot' });
  const rows = done.rows.filter(r => r.docNo === docNo);
  if (!rows.length) throw err('DOC_NOT_FOUND', `OA 快照里没有单据 ${docNo}（可能已撤回或不属于我的流程）`);
  return rows;
}

function assertProject(project, cfg) {
  const keys = (cfg.books.books || []).filter(b => b.inScope).map(b => b.key);
  if (!keys.includes(project)) throw err('BAD_PROJECT', `项目只能是 ${keys.join(' / ')}，收到「${project}」`);
  return project;
}

/** 忽略：申请人误提交给我 / 与我无关。单据本来就没入库，只写标记，不动业务数据 */
function ignore({ body }) {
  const opt = body || {};
  const docNo = String(opt.docNo || '').trim();
  if (!docNo) throw err('BAD_INPUT', '缺少 docNo');
  const apply = opt.apply === true;
  const rows = findRow(docNo);
  if (!apply) return { docNo, fdId: rows[0].fdId, dryRun: true, willIgnore: true, apply };

  return withWriteTx((db) => {
    const ts = now();
    const before = db.prepare('SELECT * FROM oa_pending_decision WHERE doc_no=?').get(docNo) || null;
    db.prepare(`INSERT INTO oa_pending_decision (doc_no, fd_id, decision, project, process_type, note, decided_by, decided_at, created_at)
       VALUES (?,?, 'ignored', NULL, NULL, ?,?,?,?)
       ON CONFLICT(doc_no) DO UPDATE SET decision='ignored', project=NULL, process_type=NULL,
         note=excluded.note, decided_by=excluded.decided_by, decided_at=excluded.decided_at`)
      .run(docNo, rows[0].fdId, opt.note || null, opt.operator || opt.by || 'web', ts, ts);
    logOperation(db, {
      operationType: 'pending_ignore', objectType: 'oa_pending_decision', objectId: docNo,
      before, after: { decision: 'ignored', note: opt.note || null }, operator: opt.operator || opt.by || 'web',
    });
    return { docNo, dryRun: false, apply, ok: true, decision: 'ignored' };
  });
}

/** 判定归属：写 oa_pending_decision（见模块顶部注释：本次范围不含后续自动入库/建票） */
function judge({ body }) {
  const opt = body || {};
  const docNo = String(opt.docNo || '').trim();
  if (!docNo) throw err('BAD_INPUT', '缺少 docNo');
  const cfg = require('./_core').cfg();
  const project = assertProject(String(opt.project || '').trim(), cfg);
  const apply = opt.apply === true;
  const rows = findRow(docNo);
  const fdId = rows[0].fdId;
  const plan = { docNo, project, processType: opt.processType || null, fdId, apply };
  if (!apply) return { ...plan, dryRun: true, willInsert: true,
    note: '部分完成范围：仅预演/保存 oa_pending_decision 判定记录，不包含后续自动入库单据表与自动建票关系（见服务端注释）' };

  return withWriteTx((db) => {
    const ts = now();
    const before = db.prepare('SELECT * FROM oa_pending_decision WHERE doc_no=?').get(docNo) || null;
    db.prepare(`INSERT INTO oa_pending_decision (doc_no, fd_id, decision, project, process_type, note, decided_by, decided_at, created_at)
         VALUES (?,?, 'judged', ?,?,?,?,?,?)
         ON CONFLICT(doc_no) DO UPDATE SET decision='judged', project=excluded.project,
           process_type=excluded.process_type, note=excluded.note,
           decided_by=excluded.decided_by, decided_at=excluded.decided_at`)
      .run(docNo, fdId, project, opt.processType || null, opt.note || null, opt.operator || opt.by || 'web', ts, ts);
    logOperation(db, {
      operationType: 'pending_judge', objectType: 'oa_pending_decision', objectId: docNo,
      before, after: { decision: 'judged', project, processType: opt.processType || null },
      operator: opt.operator || opt.by || 'web',
    });
    return {
      ...plan, dryRun: false, ok: true,
      note: '部分完成范围：仅保存 oa_pending_decision 判定记录，不包含后续自动入库单据表（oaRepo.upsertDocs）与自动建票关系（invoiceRepo.linkOaInvoice）——见服务端注释与调研报告',
    };
  });
}

/**
 * POST /api/pending/restore —— 撤销判定/忽略，把决定删掉，单据回到待判单据池。
 * 等价移植：legacy/v2_workbench2/backend/services/pendingService.js#restore，逐字照抄：
 * 只删 oa_pending_decision 这一行，不碰 oa_document（判定过的单据早已入库，撤销判定不等于删单据，
 * 那是另一个高风险动作，另开入口——2.1 原注释原样保留的判断）。
 */
function restore({ body }) {
  const opt = body || {};
  const docNo = String(opt.docNo || '').trim();
  if (!docNo) throw err('BAD_INPUT', '缺少 docNo');
  const apply = opt.apply === true;

  return withWriteTx((db) => {
    const d = db.prepare('SELECT * FROM oa_pending_decision WHERE doc_no=?').get(docNo);
    if (!d) return { docNo, apply, dryRun: !apply, ok: true, noop: true };
    if (!apply) return { docNo, apply, dryRun: true, willRestore: true, from: d.decision };
    db.prepare('DELETE FROM oa_pending_decision WHERE doc_no=?').run(docNo);
    logOperation(db, { operationType: 'pending_restore', objectType: 'oa_pending_decision', objectId: docNo, before: d, after: null, operator: opt.operator || opt.by || 'web' });
    const stillInDb = !!db.prepare('SELECT 1 x FROM oa_document WHERE doc_no=?').get(docNo);
    return { docNo, apply, dryRun: false, ok: true, from: d.decision, stillInDb };
  });
}

module.exports = { ignore, judge, restore };
