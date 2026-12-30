'use strict';
/**
 * 借款 → 借款凭单（易税）（OA 草稿） 2026-12-23 新建
 *
 * 用户口径（2026-12-23）：
 *   OA 流程板块「单据 / 税金 / 收款」后新增「借款」页签：用于日常发起税金备用金借款，
 *   按当前项目（顶栏账簿）只填一个借款金额，发起「借款凭单（易税）」（OA 模板 OAID0001）。
 *   - 机关/项目 = 项目；借款用途 = 备用金借款（表单关联下拉值 4）
 *   - 公司名称 / 所属部门 / 财务组织 = 当前账簿在 config/rules/oa-loan.json#books 的配置
 *   - 收款信息 1 行：收款人 / 实际收款人均为项目负责人（供应商档案，配置在 #payee），收款金额 = 借款金额；
 *     收款人选中后 OA 会带出 银行卡号(fd_skxxyhkh) / 收款银行名称(fd_skxxskyhmc)，脚本直接写入（2026-12-23 补）
 *   - 大写 / 本次借款可冲账金额 / 收款金额合计 由 OA 联动计算；编号留空由 OA 生成
 *   - 只暂存到 OA 草稿箱，不提交审批（与收款 / 待发转账 / 委托付款同一铁律）
 *   参考单据：示例单号（本地库 oa_document id=845）。
 *
 * 执行链：apply() 只写本地 v3_oa_loan(pending) + 生成输入 JSON → spawn tools/oa_loan_fill.js
 *   （CDP 9222 新开标签页打开 OA 新增页 → 填表 → 回读校验 → 点暂存 → 回写结果 JSON）。
 *   context()/list() 每次先 reconcile()：读结果文件把 pending 更新为 saved/failed（超过 10 分钟无结果按超时失败）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');
const { contextBook } = require('../domain/rules/bookScope');
const { upperOf } = require('../domain/rules/entrustPayMap');

const APP = path.resolve(__dirname, '..', '..');                 // app/
const RULE_FILE = path.join(APP, 'config', 'rules', 'oa-loan.json');
const FILL_TOOL = path.join(APP, 'tools', 'oa_loan_fill.js');
const STALE_MIN = 10;                                            // pending 超过 10 分钟无结果 → failed

let spawnImpl = spawn;
function _setSpawnForTest(fn) { spawnImpl = fn || spawn; }

function rules() { return JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')); }

function dirs() {
  const base = process.env.WB_LOAN_DIR || path.join(APP, 'data', 'oa_loan');
  return { base, in: path.join(base, 'in'), results: path.join(base, 'results') };
}

const pad2 = n => String(n).padStart(2, '0');
function today() { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
/** now() 同格式（'YYYY-MM-DD HH:MM:SS' 本地时间）往前推 N 分钟，用于同额防重窗口比较 */
function tsMinus(minutes) {
  const d = new Date(Date.now() - minutes * 60000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }
function yuanText(cents) { return yuan(cents).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

/** 纯计算：借款金额（分）→ 小写/大写/收款金额（同一金额，OA 会校验合计 == 小写） */
function computeAmounts(amountCents) {
  const c = Number(amountCents);
  if (!Number.isInteger(c) || c <= 0) throw err('BAD_INPUT', '借款金额必须大于 0（最多两位小数）');
  return { amountCents: c, amountText: yuan(c), amountUpper: upperOf(c) };
}

/** 当前账簿的默认表单值（全部只读规则配置，不连 OA） */
function defaultsFor(bookKey, db, R) {
  const bk = (R.books || {})[bookKey];
  if (!bk) throw err('BAD_INPUT', `未知项目（账簿）：${bookKey}`);
  const P = R.payee || {};
  const blockers = [];
  const need = ['companyId', 'companyName', 'deptId', 'deptName', 'orgId', 'orgName'];
  if (need.some(k => !bk[k])) blockers.push(`项目「${bk.short || bookKey}」未配置公司名称/所属部门/财务组织，无法自动填表`);
  const payeeNeed = ['personId', 'personName', 'personSelectedDatas', 'bankCard', 'bankName', 'actualId', 'actualName', 'actualDataFdId', 'actualDataSourceId', 'actualDataModelName', 'actualSelectedDatas'];
  if (payeeNeed.some(k => !P[k])) blockers.push('未配置收款人/实际收款人（含银行卡号/收款银行名称），无法自动填表');
  if (!R.templateId || !R.addUrl) blockers.push('未配置 OA 借款模板（templateId/addUrl），无法自动填表');
  return {
    book: bookKey,
    bookLabel: bk.short,
    projectName: bk.deptName,
    deptId: bk.deptId,
    companyId: bk.companyId,
    companyName: bk.companyName,
    orgId: bk.orgId,
    orgName: bk.orgName,
    purpose: (R.purpose && R.purpose.text) || '',
    payee: P.actualName || P.personName || '',
    date: today(),
    blockers,
  };
}

function recordOut(r) {
  return {
    id: r.id, book: r.book, projectName: r.project_name, deptId: r.dept_id, docDate: r.doc_date,
    amountCents: r.amount_cents, amountText: yuanText(r.amount_cents), amountUpper: r.amount_upper,
    purpose: r.purpose, payee: r.payee, status: r.status, oaFdId: r.oa_fd_id || null, oaDocNo: r.oa_doc_no || null,
    oaId: r.oa_id || null, linkedAt: r.linked_at || null,
    error: r.error || null, createdAt: r.created_at, finishedAt: r.finished_at || null,
  };
}

function hasCol(db, table, col) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all().some(x => x.name === col); } catch (e) { return false; }
}

/**
 * 2026-12-27（用户裁决 3①）：借款暂存后回填 OA 单号 + 关联单据。
 *   暂存那一刻 OA 编号可能还没生成（编号留空由 OA 保存/提交时生成）；OA 提交后日常同步会把单据写进
 *   oa_document（带 fd_id / doc_no）。这里按 fd_id 把台账与单据关联起来：回填 oa_doc_no 与 oa_id，
 *   已有值一律不动（COALESCE）；旧库未跑迁移 0027 时只回填编号、不碰 oa_id 列。
 */
function backfillLinks(c) {
  const db0 = dbm.open(c, { write: false });
  let hasOaId = false; let rows = [];
  try {
    hasOaId = hasCol(db0, 'v3_oa_loan', 'oa_id');
    try {
      rows = db0.prepare(`SELECT l.id, l.oa_doc_no, l.oa_fd_id${hasOaId ? ', l.oa_id' : ''}, d.id AS doc_id, d.doc_no
        FROM v3_oa_loan l JOIN oa_document d ON d.fd_id = l.oa_fd_id
        WHERE l.oa_fd_id IS NOT NULL AND l.oa_fd_id <> ''
          AND (l.oa_doc_no IS NULL OR l.oa_doc_no = ''${hasOaId ? ' OR l.oa_id IS NULL' : ''})`).all();
    } catch (e) { rows = []; }   // 精简测试库无 oa_document / fd_id 列 → 跳过
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!rows.length) return 0;
  let n = 0;
  withWriteTx(w => {
    const up = hasOaId
      ? w.prepare(`UPDATE v3_oa_loan SET oa_doc_no = COALESCE(NULLIF(oa_doc_no, ''), ?), oa_id = COALESCE(oa_id, ?), linked_at = COALESCE(linked_at, ?) WHERE id=?`)
      : w.prepare(`UPDATE v3_oa_loan SET oa_doc_no = COALESCE(NULLIF(oa_doc_no, ''), ?) WHERE id=?`);
    const at = now();
    for (const r of rows) {
      if (hasOaId) up.run(r.doc_no || null, r.doc_id || null, at, r.id);
      else up.run(r.doc_no || null, r.id);
      n++;
    }
    if (n) logOperation(w, { operationType: 'oa_loan.link', objectType: 'oa_loan', objectId: 'batch', before: null, after: { linked: n } });
  });
  return n;
}

function listRecords(db, book, limit = 30) {
  const rows = book
    ? db.prepare('SELECT * FROM v3_oa_loan WHERE book = ? ORDER BY id DESC LIMIT ?').all(book, limit)
    : db.prepare('SELECT * FROM v3_oa_loan ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(recordOut);
}

/** 读结果文件把 pending 收尾（saved/failed），并对超时未回执的标记 failed */
function reconcile(cfg) {
  const c = cfg || load();
  const d = dirs();
  let pend = [];
  const db0 = dbm.open(c, { write: false });
  try { pend = db0.prepare("SELECT id, created_at FROM v3_oa_loan WHERE status = 'pending' ORDER BY id").all(); }
  finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!pend.length) { backfillLinks(c); return; }

  const ups = [];
  const nowMs = Date.now();
  for (const r of pend) {
    const file = path.join(d.results, `result_${r.id}.json`);
    let j = null;
    if (fs.existsSync(file)) {
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* 结果文件可能写到一半，下一轮再读 */ }
    }
    if (j && (j.status === 'saved' || j.status === 'failed')) {
      ups.push({ id: r.id, status: j.status, fdId: j.fdId || null, docNo: j.docNo || null, error: j.error || null });
      continue;
    }
    const t0 = Date.parse(String(r.created_at || '').replace(' ', 'T'));
    if (Number.isFinite(t0) && nowMs - t0 > STALE_MIN * 60000) {
      ups.push({ id: r.id, status: 'failed', fdId: null, docNo: null, error: `发起超时：${STALE_MIN} 分钟内没有收到填表结果（脚本可能中断，请先到 OA 草稿箱核对再决定是否重发）` });
    }
  }
  if (ups.length) {
    withWriteTx(db => {
      const up = db.prepare(`UPDATE v3_oa_loan SET status=?, oa_fd_id=COALESCE(?, oa_fd_id), oa_doc_no=COALESCE(?, oa_doc_no), error=?, finished_at=? WHERE id=? AND status='pending'`);
      const at = now();
      for (const u of ups) {
        up.run(u.status, u.fdId, u.docNo, u.error, at, u.id);
        logOperation(db, { operationType: 'oa_loan.result', objectType: 'oa_loan', objectId: String(u.id), before: { status: 'pending' }, after: u });
      }
    });
  }
  backfillLinks(c);
}

function resolveBook(qBook, R, registry = load().books) {
  const key = contextBook(registry, qBook, R.books || {});
  if (!key) throw err('BAD_INPUT', '账簿未启用或本表单未配置该账簿，请核对项目和默认账簿');
  return key;
}

/** GET /api/v3/oa-loan/context —— 当前账簿默认值 + 最近发起记录 */
function context({ query = {}, cfg } = {}) {
  const c = cfg || load();
  const R = rules();
  const book = resolveBook(query.book, R, c.books);
  reconcile(c);
  const db = dbm.open(c, { write: false });
  try {
    const d = defaultsFor(book, db, R);
    return { ...d, records: listRecords(db, book) };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** GET /api/v3/oa-loan/list —— 最近发起记录（可按 book 过滤） */
function list({ query = {}, cfg } = {}) {
  const c = cfg || load();
  const R = rules();
  reconcile(c);
  const k = String(query.book || '').trim();
  const book = k && R.books[k] ? k : null;
  const db = dbm.open(c, { write: false });
  try { return { items: listRecords(db, book, 50) }; }
  finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** 构造填表字段（语义键 → 值）；脚本按 fieldIds 映射成 OA 的 fd_xxx 输入名 */
function buildPayload(defaults, amounts, opts, R) {
  const F = R.fields;
  const P = R.payee || {};
  const text = yuan(amounts.amountCents);
  const fields = {
    jk: R.jkValue || '',
    companyId: defaults.companyId || '',
    companyName: defaults.companyName || '',
    deptId: defaults.deptId || '',
    deptName: defaults.projectName || '',
    orgId: defaults.orgId || '',
    orgName: defaults.orgName || '',
    purpose: (R.purpose && R.purpose.value) || '',
    purposeText: (R.purpose && R.purpose.text) || '',
    amount: text,
    amountUpper: amounts.amountUpper,
    canOffset: text,
    total: text,
    payeeType: R.payeeTypeValue || '',
    payee: P.personId || '',
    payeeText: P.personName || '',
    payeeSelected: P.personSelectedDatas || '',
    payeeBankCard: P.bankCard || '',
    payeeBankName: P.bankName || '',
    payeeAmount: text,
    actualPayee: P.actualId || '',
    actualPayeeText: P.actualName || '',
    actualPayeeDataFdId: P.actualDataFdId || '',
    actualPayeeDataSourceId: P.actualDataSourceId || '',
    actualPayeeDataModelName: P.actualDataModelName || '',
    actualPayeeSelected: P.actualSelectedDatas || '',
  };
  return {
    fieldIds: F,
    fields,
    docNoPattern: R.docNoPattern || '',
    meta: {
      book: defaults.book, projectName: defaults.projectName, deptId: defaults.deptId,
      docDate: opts.docDate, purpose: defaults.purpose, payee: defaults.payee,
      amountCents: amounts.amountCents, amountUpper: amounts.amountUpper,
    },
  };
}

function markFailed(cfg, id, message) {
  try {
    withWriteTx(db => {
      db.prepare(`UPDATE v3_oa_loan SET status='failed', error=?, finished_at=? WHERE id=? AND status='pending'`).run(String(message).slice(0, 500), now(), id);
      logOperation(db, { operationType: 'oa_loan.failed', objectType: 'oa_loan', objectId: String(id), before: { status: 'pending' }, after: { status: 'failed', error: message } });
    });
  } catch (e) { /* 标记失败本身出错不掩盖原始异常 */ }
}

/**
 * POST /api/v3/oa-loan/apply —— 发起（只暂存 OA 草稿）
 * body: { book, amountCents | amountYuan, docDate? }
 */
function apply({ body = {}, cfg } = {}) {
  const c = cfg || load();
  const R = rules();
  const b = body || {};
  const book = String(b.book || '').trim();
  if (!book || !(R.books || {})[book]) throw err('BAD_INPUT', '请先在顶栏选择项目（账簿）再发起借款');

  reconcile(c);

  const db0 = dbm.open(c, { write: false });
  let defaults; let busy;
  try {
    busy = db0.prepare("SELECT id FROM v3_oa_loan WHERE status='pending' AND book=? ORDER BY id DESC LIMIT 1").get(book) || null;
    defaults = defaultsFor(book, db0, R);
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (busy) throw err('BUSY', `上一笔借款（#${busy.id}）还在发起中，请等它完成后刷新再看`);
  if (defaults.blockers.length) throw err('BAD_INPUT', defaults.blockers.join('；'));

  let amountCents = b.amountCents;
  if (amountCents == null && b.amountYuan != null) amountCents = Math.round(Number(b.amountYuan) * 100);
  amountCents = Number(amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw err('BAD_INPUT', '请填写大于 0 的借款金额（最多两位小数）');
  const amounts = computeAmounts(amountCents);

  // 2026-12-27（用户裁决 3①）：同项目同金额窗口内重复发起先提醒确认（默认 dry-run 语义：不确认不写台账、不启脚本）
  if (b.confirmDuplicate !== true) {
    const DG = R.duplicateGuard || {};
    const winMin = Number(DG.windowMinutes);
    if (!Number.isFinite(winMin) || winMin <= 0) throw err('CONFIG', 'oa-loan.json 缺 duplicateGuard.windowMinutes（同额防重窗口）');
    const dbD = dbm.open(c, { write: false });
    let dups = [];
    try {
      dups = dbD.prepare(`SELECT id, status, amount_cents, created_at, oa_doc_no, oa_fd_id FROM v3_oa_loan
        WHERE book=? AND amount_cents=? AND status IN ('pending','saved') AND created_at >= ?
        ORDER BY id DESC`).all(book, amountCents, tsMinus(winMin));
    } finally { try { dbD.close(); } catch (e) { /* ignore */ } }
    if (dups.length) {
      const list = dups.map(x => `#${x.id}（${x.created_at}${x.oa_doc_no ? '，编号 ' + x.oa_doc_no : ''}，${x.status === 'pending' ? '发起中' : '已暂存'}）`).join('；');
      return {
        ok: false, needConfirm: true,
        message: `同项目（${defaults.bookLabel}）${winMin} 分钟内已有同金额 ¥${yuanText(amountCents)} 的借款发起：${list}。确认不是重复发起再点「仍要发起」；若是重复请先到 OA 草稿箱核对原草稿。`,
        duplicates: dups.map(x => ({
          id: x.id, status: x.status, amountCents: x.amount_cents, createdAt: x.created_at,
          oaDocNo: x.oa_doc_no || null, oaFdId: x.oa_fd_id || null,
        })),
      };
    }
  }

  const docDate = b.docDate != null && String(b.docDate).trim() ? String(b.docDate).trim() : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(docDate) || Number.isNaN(Date.parse(docDate))) throw err('BAD_INPUT', `日期格式应为 YYYY-MM-DD：${docDate}`);

  const payload = buildPayload(defaults, amounts, { docDate }, R);
  const at = now();
  const id = withWriteTx(db => {
    const info = db.prepare(`INSERT INTO v3_oa_loan
      (book, project_name, dept_id, doc_date, amount_cents, amount_upper, purpose, payee, status, payload_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`)
      .run(book, defaults.projectName, defaults.deptId, docDate, amountCents, amounts.amountUpper, defaults.purpose, defaults.payee, JSON.stringify(payload), at);
    const rid = Number(info.lastInsertRowid);
    logOperation(db, {
      operationType: 'oa_loan.apply', objectType: 'oa_loan', objectId: String(rid), before: null,
      after: { book, projectName: defaults.projectName, docDate, amountCents, amountUpper: amounts.amountUpper, purpose: defaults.purpose, payee: defaults.payee },
    });
    return rid;
  });

  const d = dirs();
  fs.mkdirSync(d.in, { recursive: true });
  fs.mkdirSync(d.results, { recursive: true });
  const inFile = path.join(d.in, `${id}.json`);
  const resultFile = path.join(d.results, `result_${id}.json`);
  fs.writeFileSync(inFile, JSON.stringify({ id, templateId: R.templateId, addUrl: R.addUrl, signFdAttId: R.signFdAttId || '', resultFile, ...payload }, null, 1), 'utf8');
  const logFile = path.join(d.results, `run_${id}.log`);

  let pid = null;
  let outFd = null;
  try {
    outFd = fs.openSync(logFile, 'a');
    const child = spawnImpl(process.execPath, [FILL_TOOL, inFile], {
      cwd: APP, detached: true, stdio: ['ignore', outFd, outFd], windowsHide: true,
    });
    if (child && typeof child.on === 'function') child.on('exit', () => { try { fs.closeSync(outFd); } catch (e) { /* ignore */ } });
    if (child && typeof child.unref === 'function') child.unref();
    pid = (child && child.pid) || null;
  } catch (e) {
    if (outFd != null) { try { fs.closeSync(outFd); } catch (e2) { /* ignore */ } }
    markFailed(c, id, '启动填表脚本失败：' + ((e && e.message) || e));
    throw err('NO_TOOL', '启动填表脚本失败：' + ((e && e.message) || e));
  }

  return {
    ok: true, id, status: 'pending', pid, logFile,
    record: {
      id, book, projectName: defaults.projectName, docDate,
      amountCents, amountText: yuanText(amountCents), amountUpper: amounts.amountUpper,
      purpose: defaults.purpose, payee: defaults.payee, status: 'pending', createdAt: at,
    },
    hint: '填表脚本已在后台启动（打开 OA 新增页填表并暂存，约 20–40 秒）。请保持 Chrome 开着 OA，页面会自动刷新结果。',
  };
}

module.exports = {
  context, list, apply, rules, computeAmounts, buildPayload, defaultsFor, reconcile, backfillLinks,
  _internals: { dirs, resolveBook, today, yuan },
  _setSpawnForTest,
};
