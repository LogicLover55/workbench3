'use strict';
/**
 * 项目计息（项目借款计息表 XMJKJSB）抓取与打印 2026-12-25 新建
 *
 * 用户口径（2026-12-25）：
 *   项目借款计息表需要抓取，在 OA 流程里新增板块「项目计息」；读取表单字段（日期 / 合计 / 明细表行），
 *   松岭的显示松岭对应的行、竹溪的显示竹溪对应的行（按 books.json 关键词匹配明细「项目名称」）；
 *   并加入审批视图打印（复用 oa_print 的打印链路，oa-print.json#docTypes 加 interest）。
 *
 * 数据链：
 *   1) OA 清单快照（data/oa_myflow.json，含待审；历史完结单在 data/oa/oa_done.json）→ 按 oa-interest.json
 *      的单号/标题正则筛出计息表单据，排除作废类状态；同单号取最新一条。
 *   2) 表单快照 data/oa/oa_form.json 缺该单时，spawn backend/fetchers/oa/form.js --fd=… --force 补抓。
 *   3) domain/rules/interest.js#extract 解析（纯函数）→ 写 v3_oa_interest_doc + v3_oa_interest_row。
 *   不入 oa_document、不走凭证状态机（机关级共享单据，一张表含多个项目行）。
 *
 * 每日同步（syncDaily.runOa 收尾）自动调用 syncFromOa；也可 node tools/oa_interest_sync.js 手动补。
 * 只读 OA / 快照，只写本工作台自有表；失败不阻断同步（返回 errors）。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');
const interest = require('../domain/rules/interest');
const oaPrint = require('./oa_print');

const APP = path.resolve(__dirname, '..', '..');
const VERSION = 'oa-interest-sync-v1';

function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; }
}
function fileMtime(file) { try { return fs.statSync(file).mtimeMs; } catch (e) { return 0; } }

/** 从 OA 快照收集计息表单据（同单号取最新；排除状态由配置正则） */
function collectDocs(R) {
  const rows = [];
  const seen = new Map();
  const files = [path.join(APP, 'data', 'oa_myflow.json'), path.join(APP, 'data', 'oa', 'oa_done.json')];
  for (const f of files) {
    const j = readJson(f, null);
    if (!j || !Array.isArray(j.rows)) continue;
    for (const r of j.rows) {
      if (!r || !r.docNo || !r.fdId) continue;
      let ok = false;
      try { ok = interest.docMatches(r, R); } catch (e) { ok = false; }
      if (!ok) continue;
      const prev = seen.get(r.docNo);
      const t = String(r.endTime || r.createTime || r.resolveTime || '');
      if (!prev || t >= prev.t) seen.set(r.docNo, { r, t });
    }
  }
  for (const { r } of seen.values()) rows.push(r);
  rows.sort((a, b) => String(b.endTime || b.createTime || '').localeCompare(String(a.endTime || a.createTime || '')));
  return rows;
}

function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16); }

/**
 * 抓取并落库（同步函数）
 * @param {{fetch?:boolean, apply?:boolean, rows?:Array, forms?:Object, formFile?:string, snapFiles?:string[]}} opt
 * @returns {{version:string, docs:number, matchedDocs:number, rows:number, inserted:number, updated:number, skipped:string[], fetchedForms:string[], errors:string[], ms:number}}
 */
function syncFromOa(opt = {}) {
  const t0 = Date.now();
  const cfg = load();
  const R = cfg.rules;
  const fetch = opt.fetch !== false;
  const apply = opt.apply !== false;
  const errors = [];
  const out = { version: VERSION, docs: 0, matchedDocs: 0, rows: 0, inserted: 0, updated: 0, skipped: [], fetchedForms: [], errors, ms: 0 };

  if (String(process.env.WB3_OA_INTEREST || '').toLowerCase() === 'off') {
    return { ...out, skipped: ['disabled'], ms: Date.now() - t0 };
  }

  const rawRows = Array.isArray(opt.rows) ? opt.rows : collectDocs(R);
  const docRows = rawRows.filter((r) => { try { return interest.docMatches(r, R); } catch (e) { return false; } });
  const formFile = opt.formFile || path.join(APP, 'data', 'oa', 'oa_form.json');
  let forms = opt.forms || (readJson(formFile, { forms: {} }).forms || {});

  // 缺表单快照的单据 → spawn form.js 补抓（一次最多 10 张，避免同步被拖太久）
  const missing = [];
  for (const r of docRows) {
    const f = forms[r.fdId];
    if (!f || !f.fields || !Object.keys(f.fields).length) missing.push(r);
  }
  if (fetch && missing.length && !opt.forms) {
    const pick = missing.slice(0, 10);
    try {
      const r = spawnSync(process.execPath, [
        path.join(APP, 'backend', 'fetchers', 'oa', 'form.js'),
        `--fd=${pick.map(x => x.fdId).join(',')}`,
        '--force',
      ], { cwd: APP, encoding: 'utf8', timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
      if (r.status !== 0) errors.push(`补抓计息表表单失败（exit ${r.status}）：${String((r.stderr || r.stdout || '').slice(-200))}`);
      else out.fetchedForms = pick.map(x => x.docNo);
      const again = readJson(formFile, { forms: {} }).forms || {};
      forms = Object.assign({}, forms, again);
    } catch (e) {
      errors.push(`补抓计息表表单异常：${String(e.message || e).slice(0, 200)}`);
    }
  }

  const parsed = [];
  for (const r of docRows) {
    const f = forms[r.fdId];
    if (!f || !f.fields || !Object.keys(f.fields).length) { out.skipped.push(r.docNo); continue; }
    let ex;
    try { ex = interest.extract(f, R, cfg.books.books || []); }
    catch (e) { errors.push(`${r.docNo} 解析失败：${String(e.message || e).slice(0, 200)}`); out.skipped.push(r.docNo); continue; }
    parsed.push({
      docNo: r.docNo, fdId: r.fdId, title: r.title || '', applicant: r.person || '',
      oaStatus: r.status || '', createTime: r.createTime || null, completedAt: r.endTime || null,
      ex, sourceHash: sha1(JSON.stringify({ fields: f.fields, tables: f.tables || {}, docNo: r.docNo })),
    });
  }
  out.docs = docRows.length;
  out.rows = parsed.reduce((s, p) => s + p.ex.rows.length, 0);
  out.matchedDocs = parsed.filter(p => p.ex.rows.some(x => x.book)).length;
  if (!apply) { out.ms = Date.now() - t0; out.applied = false; return out; }

  const ts = now();
  withWriteTx((db) => {
    const getDoc = db.prepare('SELECT id FROM v3_oa_interest_doc WHERE doc_no=?');
    const insDoc = db.prepare(`INSERT INTO v3_oa_interest_doc
      (doc_no,fd_id,title,applicant,oa_status,doc_date,doc_code,total_cents,create_time,completed_at,source_hash,fetched_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const updDoc = db.prepare(`UPDATE v3_oa_interest_doc SET fd_id=?,title=?,applicant=?,oa_status=?,doc_date=?,doc_code=?,total_cents=?,
      create_time=?,completed_at=?,source_hash=?,fetched_at=?,updated_at=? WHERE id=?`);
    // 2026-12-29：行按 (doc_id,row_no) 原地 upsert，保留 v3_oa_interest_row.id ——
    //   v3_oa_interest_voucher.row_id 指向本表 id；原来每次同步 DELETE 后重插会换 id，
    //   已生成草稿的计息行同步一次就与草稿失联（draftId 变空，已记账的行又显示成未记账）。
    const upRow = db.prepare(`INSERT INTO v3_oa_interest_row
      (doc_id,row_no,book,project_name,loan_balance_cents,rate,start_date,end_date,interest_cents,remark,raw_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(doc_id,row_no) DO UPDATE SET
        book=excluded.book, project_name=excluded.project_name, loan_balance_cents=excluded.loan_balance_cents,
        rate=excluded.rate, start_date=excluded.start_date, end_date=excluded.end_date,
        interest_cents=excluded.interest_cents, remark=excluded.remark, raw_json=excluded.raw_json`);
    const listRows = db.prepare('SELECT id, row_no FROM v3_oa_interest_row WHERE doc_id=?');
    const delRow = db.prepare('DELETE FROM v3_oa_interest_row WHERE id=?');
    for (const p of parsed) {
      const ex = p.ex;
      const old = getDoc.get(p.docNo);
      let id;
      if (old) {
        updDoc.run(p.fdId, p.title, p.applicant, p.oaStatus, ex.date, ex.code, ex.totalCents, p.createTime, p.completedAt,
          p.sourceHash, ts, ts, old.id);
        id = old.id; out.updated++;
      } else {
        const rr = insDoc.run(p.docNo, p.fdId, p.title, p.applicant, p.oaStatus, ex.date, ex.code, ex.totalCents,
          p.createTime, p.completedAt, p.sourceHash, ts, ts, ts);
        id = Number(rr.lastInsertRowid); out.inserted++;
      }
      const keep = new Set(ex.rows.map(r => Number(r.rowNo)));
      for (const row of ex.rows) {
        upRow.run(id, row.rowNo, row.book, row.projectName, row.loanBalanceCents, row.rate, row.startDate,
          row.endDate, row.interestCents, row.remark || null, JSON.stringify(row.raw || {}));
      }
      for (const gone of listRows.all(id)) { if (!keep.has(Number(gone.row_no))) delRow.run(gone.id); }
      logOperation(db, {
        operationType: 'import_oa_interest', objectType: 'oa_interest_doc', objectId: id,
        before: null, after: { docNo: p.docNo, rows: ex.rows.length, matched: ex.rows.filter(x => x.book).length, status: p.oaStatus }, operator: 'sync',
      });
    }
    // 2026-12-29：同步末尾做一次幂等自愈（失联的草稿关联改指现行行 id；漏声明无流程的计息凭证补 oa_exempt）
    const fixed = reconcileInterest(db, R, ts);
    out.relinked = fixed.relinked; out.exempted = fixed.exempted;
  });
  out.ms = Date.now() - t0;
  return out;
}

/**
 * 2026-12-29 计息凭证状态自愈（幂等，每次 syncFromOa 末尾跑一次）：
 *  ① 草稿关联失联：v3_oa_interest_voucher.row_id 指向的计息行已不存在（历史同步删行重插换了 id）→
 *     按草稿 meta_json.interest 的 docId + book + interestCents 在现行行里唯一匹配，把关联改指到现行 row_id；
 *  ② 计息草稿写入 NCC 时漏声明「本凭证无流程」（autoOaExempt 上线前写入的，如松岭 2026-12 第57号）→
 *     按 oa-interest.json#voucher.autoOaExempt 补 oa_exempt=1 并留审计。
 * 返回 { relinked, exempted }。
 */
function reconcileInterest(db, R, ts) {
  const out = { relinked: 0, exempted: 0 };
  const links = db.prepare(`SELECT iv.row_id, iv.draft_id, iv.doc_id, iv.book, vd.meta_json
    FROM v3_oa_interest_voucher iv JOIN voucher_draft vd ON vd.id = iv.draft_id`).all();
  const rowExists = db.prepare('SELECT 1 AS x FROM v3_oa_interest_row WHERE id=?');
  const findRow = db.prepare('SELECT id FROM v3_oa_interest_row WHERE doc_id=? AND book=? AND interest_cents=?');
  const updLink = db.prepare('UPDATE v3_oa_interest_voucher SET row_id=? WHERE row_id=?');
  const linked = new Set(links.map(l => Number(l.row_id)));
  for (const l of links) {
    if (rowExists.get(l.row_id)) continue;
    let meta = {};
    try { meta = (JSON.parse(l.meta_json || '{}').interest) || {}; } catch (e) { meta = {}; }
    const docId = Number(meta.docId != null ? meta.docId : l.doc_id);
    const book = meta.book || l.book;
    const cents = meta.interestCents != null ? Number(meta.interestCents) : null;
    if (!docId || !book || cents == null) continue;
    const hits = findRow.all(docId, book, cents).filter(r => !linked.has(Number(r.id)));
    if (hits.length !== 1) continue;
    updLink.run(hits[0].id, l.row_id);
    linked.delete(Number(l.row_id)); linked.add(Number(hits[0].id));
    logOperation(db, {
      operationType: 'oa.interest.relink', objectType: 'oa_interest_row', objectId: String(hits[0].id),
      before: { rowId: l.row_id, draftId: l.draft_id }, after: { rowId: hits[0].id, draftId: l.draft_id }, operator: 'sync',
    });
    out.relinked++;
  }
  const AE = ((R.oaInterest || {}).voucher || {}).autoOaExempt || {};
  if (AE.enabled === true && AE.sourceType) {
    const drafts = db.prepare(`SELECT id, draft_no, ncc_pk_voucher FROM voucher_draft
      WHERE source_type=? AND status IN ('entered','posted') AND IFNULL(ncc_pk_voucher,'')<>'' AND ncc_vanished_at IS NULL`).all(AE.sourceType);
    const getV = db.prepare('SELECT id, oa_exempt, oa_exempt_note FROM ncc_voucher WHERE pk_voucher=? AND vanished_at IS NULL');
    const setEx = db.prepare('UPDATE ncc_voucher SET oa_exempt=1, oa_exempt_note=?, oa_exempt_by=?, oa_exempt_at=?, updated_at=? WHERE id=? AND IFNULL(oa_exempt,0)<>1');
    for (const d of drafts) {
      const v = getV.get(String(d.ncc_pk_voucher));
      if (!v || Number(v.oa_exempt || 0) === 1) continue;
      const r = setEx.run(AE.note, 'sync', ts, ts, v.id);
      if (!r.changes) continue;
      logOperation(db, {
        operationType: 'voucher_oa_exempt', objectType: 'voucher', objectId: String(v.id),
        before: { oa_exempt: Number(v.oa_exempt || 0), note: v.oa_exempt_note || null },
        after: { oa_exempt: 1, note: AE.note, auto: AE.sourceType, backfill: d.draft_no }, operator: 'sync',
      });
      out.exempted++;
    }
  }
  return out;
}

/** POST /api/v3/oa-interest/docs/:id/print-view —— 项目计息审批视图打印（复用 oa_print 链路） */
async function printView({ params, query, body }) {
  const id = Number(params && params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('BAD_INPUT', '缺少计息表主键，无法打印审批视图');
  const cfg = load();
  const R = cfg.rules;
  const db = dbm.open(cfg, { write: false });
  let row = null;
  try { row = db.prepare('SELECT * FROM v3_oa_interest_doc WHERE id=?').get(id); }
  finally { try { db.close(); } catch (e) { /* ignore */ } }
  if (!row) throw err('DOC_NOT_FOUND', `找不到项目计息表 #${id}`);
  const doc = {
    id: row.id, fd_id: row.fd_id, doc_no: row.doc_no, title: row.title,
    process_type: R.oaInterest.processType, source_hash: row.source_hash,
    source_updated_at: row.updated_at, updated_at: row.updated_at,
  };
  const force = !!((query && (query.force === '1' || query.force === 'true')) || (body && body.force === true));
  const ticket = !!((query && (query.ticket === '1' || query.ticket === 'true')) || (body && body.ticket === true));
  return oaPrint.printViewDoc(doc, { force, ticket, objectType: 'oa_interest_doc' });
}

/* ── 2026-12-28：项目计息生成凭证草稿（参考松岭 2026-09 第48号凭证）──
 * 用户口径（12-28）：项目计息并入单据「筛选」同一层级，同一行加入「生成凭证」；
 * 生成内容参考松岭 2026-09 第48号凭证：摘要「{quarter}季度项目借款计息」，借 660399 财务费用\其他财务费用，
 * 贷 100501 内部往来\内行存款（辅助核算 客商=config/rules/oa-interest.json#voucher.credit.aux.counterparty）。
 * 只写本地 voucher_draft + v3_oa_interest_voucher，不写 NCC；一行计息明细一张草稿。
 * 已有 NCC 凭证（同账簿+同年月+借方金额相同+摘要含「计息」）或已有未作废草稿 → 阻断，不重复生成。 */
function buildPlans(db, rowIds, R, today, cfg) {
  const books = new Map((cfg.books.books || []).map(b => [b.key, b]));
  const V = (R.oaInterest && R.oaInterest.voucher) || {};
  const kw = V.existingVoucher && V.existingVoucher.summaryKeyword;
  const getRow = db.prepare(`SELECT r.id AS row_id, r.doc_id, r.row_no, r.book, r.project_name, r.loan_balance_cents, r.rate,
      r.start_date, r.end_date, r.interest_cents, r.remark, d.doc_no, d.doc_date, d.title, d.oa_status
    FROM v3_oa_interest_row r JOIN v3_oa_interest_doc d ON d.id = r.doc_id WHERE r.id = ?`);
  const getLink = db.prepare(`SELECT iv.draft_id, iv.draft_no, vd.status FROM v3_oa_interest_voucher iv
    LEFT JOIN voucher_draft vd ON vd.id = iv.draft_id WHERE iv.row_id = ?`);
  const findPosted = db.prepare(`SELECT id, voucher_no, voucher_date, summary FROM v3_ncc_voucher_active
    WHERE book=? AND fiscal_year=? AND period=? AND debit_cents=? AND summary LIKE ? ORDER BY voucher_no LIMIT 1`);
  return rowIds.map((id) => {
    const row = getRow.get(id);
    if (!row) return { rowId: id, row: null, plan: null, blockers: [`计息行 #${id} 不存在`], ready: false };
    const plan = interest.voucherOf({
      row: { book: row.book, interestCents: row.interest_cents },
      doc: { date: row.doc_date }, rules: R, today,
    });
    const blockers = [...plan.blockers];
    const bi = row.book ? books.get(row.book) : null;
    if (row.book && (!bi || bi.inScope === false)) blockers.push(`账簿「${(bi && bi.label) || row.book}」未纳入本期范围`);
    const link = getLink.get(id);
    if (link && link.status && link.status !== 'cancelled') blockers.push(`该计息行已生成草稿 ${link.draft_no}，请直接打开草稿`);
    if (plan.ok && kw) {
      const yyyy = Number(plan.period.slice(0, 4));
      const mm = plan.period.slice(5);
      const pv = findPosted.get(row.book, yyyy, mm, row.interest_cents, `%${kw}%`);
      if (pv) blockers.push(`已有 NCC 凭证 ${yyyy}年${Number(mm)}期第${pv.voucher_no}号「${pv.summary}」，不重复生成`);
      plan.postedVoucher = pv ? { voucherNo: pv.voucher_no, date: pv.voucher_date, summary: pv.summary } : null;
    }
    return { rowId: id, row, plan, blockers, ready: blockers.length === 0 };
  });
}

function planBrief(p) {
  const r = p.row || {};
  return {
    rowId: p.rowId, ready: p.ready, blockers: p.blockers,
    docNo: r.doc_no || null, projectName: r.project_name || null, book: r.book || null,
    date: r.doc_date || null, interestCents: r.interest_cents == null ? null : Number(r.interest_cents),
    summary: p.plan ? p.plan.summary : null, voucherDate: p.plan ? p.plan.voucherDate : null,
    period: p.plan ? p.plan.period : null, lines: p.plan ? p.plan.lines : [],
  };
}

/**
 * POST /api/v3/oa-interest/voucher  body: { rowIds:[计息行id...], apply, operator }
 * apply!==true 只预演不落库；apply===true 任一行被阻断则整批不生成（错误里列明原因）。
 */
function generateVoucher({ body }) {
  const b = body || {};
  const rowIds = [...new Set((Array.isArray(b.rowIds) ? b.rowIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!rowIds.length) throw err('PARAM_INVALID', '缺少 rowIds（计息行 id 清单）');
  if (rowIds.length > 50) throw err('PARAM_INVALID', '一次最多生成 50 行计息明细');
  const apply = b.apply === true;
  const operator = String(b.operator || 'web');
  const cfg = load();
  const R = cfg.rules;
  const today = now().slice(0, 10);

  if (!apply) {
    const rdb = dbm.open(cfg, { write: false });
    try {
      const plans = buildPlans(rdb, rowIds, R, today, cfg);
      return { apply: false, plans: plans.map(planBrief), blocked: plans.filter(p => !p.ready).map(planBrief), readyCount: plans.filter(p => p.ready).length };
    } finally { try { rdb.close(); } catch (e) { /* ignore */ } }
  }

  return withWriteTx((db) => {
    const plans = buildPlans(db, rowIds, R, today, cfg);
    const blocked = plans.filter(p => !p.ready);
    if (blocked.length) {
      const msg = blocked.map(p => `${(p.row && p.row.project_name) || ('#' + p.rowId)}：${p.blockers.join('；')}`).join(' | ');
      throw err('INTEREST_VOUCHER_BLOCKED', msg, { blocked: blocked.map(planBrief) });
    }
    const ts = now();
    const { nextDraftNo } = require('./voucher_generate');
    const svc = require('../app/queries/services/voucherDraftService');
    const insDraft = db.prepare(`INSERT INTO voucher_draft
      (draft_no,book,fiscal_year,period,voucher_date,source_type,oa_id,oa_ids,status,template_version,template_json,
       summary,attachment,meta_json,total_debit_cents,total_credit_cents,lines_json,validation_json,
       confirmed_by,confirmed_at,ncc_pk_voucher,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const upLink = db.prepare(`INSERT INTO v3_oa_interest_voucher (row_id,doc_id,book,draft_id,draft_no,generated_at,operator)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(row_id) DO UPDATE SET doc_id=excluded.doc_id, book=excluded.book, draft_id=excluded.draft_id,
        draft_no=excluded.draft_no, generated_at=excluded.generated_at, operator=excluded.operator`);
    const created = [];
    for (const p of plans) {
      const row = p.row;
      const plan = p.plan;
      const lines = plan.lines.map((l, i) => ({ ...l, no: i + 1 }));
      const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      if (debit !== credit) throw err('DRAFT_INVALID', `${row.project_name}：借贷不平（借 ${debit} / 贷 ${credit}），不落库`);
      let validation = null;
      try { validation = svc.validateLines({ book: row.book, lines, docs: [], draftId: null }); }
      catch (e) { validation = { skipped: true, error: String(e.message || e) }; }
      const draftNo = nextDraftNo(db, row.book, plan.period);
      const res = insDraft.run(
        draftNo, row.book, Number(plan.period.slice(0, 4)), plan.period, plan.voucherDate, 'interest', null, null, 'draft',
        R.oaInterest.version || null, JSON.stringify({ file: 'config/rules/oa-interest.json', template: 'interest', label: R.oaInterest.label }),
        plan.summary, 1,
        JSON.stringify({
          interest: {
            rowId: row.row_id, docId: row.doc_id, docNo: row.doc_no, book: row.book, projectName: row.project_name,
            quarter: plan.quarter, docDate: row.doc_date, startDate: row.start_date, endDate: row.end_date,
            interestCents: row.interest_cents, oaStatus: row.oa_status || null,
          },
          operator, generatedAt: ts,
        }),
        debit, credit, JSON.stringify(lines), validation ? JSON.stringify(validation) : null,
        null, null, null, ts, ts,
      );
      const draftId = Number(res.lastInsertRowid);
      upLink.run(row.row_id, row.doc_id, row.book, draftId, draftNo, ts, operator);
      logOperation(db, {
        operationType: 'oa.interest.voucher', objectType: 'voucher_draft', objectId: String(draftId),
        after: { draftNo, book: row.book, period: plan.period, voucherDate: plan.voucherDate, summary: plan.summary, rowId: row.row_id, docNo: row.doc_no, debit, credit, lines: lines.length },
        operator,
      });
      created.push({
        draftId, draftNo, book: row.book, period: plan.period, voucherDate: plan.voucherDate, summary: plan.summary,
        totalDebitCents: debit, totalCreditCents: credit, lines, validation,
        rowId: row.row_id, docNo: row.doc_no, projectName: row.project_name,
      });
    }
    const nos = created.map(x => x.draftNo);
    return {
      apply: true, ok: true, count: created.length, draftNos: nos, drafts: created,
      draftId: created.length === 1 ? created[0].draftId : null,
      hint: `已生成 ${created.length} 张凭证草稿（${nos.join('、')}）。下一步在「NCC 凭证」核对后写入 NCC；本操作未连外部系统。`,
    };
  });
}

module.exports = { VERSION, syncFromOa, printView, generateVoucher, _internals: { collectDocs, buildPlans } };
