'use strict';
/**
 * 收款 → 公司内部资金转账审批表（OA 草稿） 2026-12-18 新建
 *
 * 用户口径（2026-12-18）：
 *   OA 流程板块「单据 / 税金」后新增「收款」页签：按当前项目（顶栏账簿）填写收款金额，
 *   发起「公司内部资金转账审批表」（OA 模板 OAID0002）。
 *   - 转出金额（表单「小写」）= 收款金额 − 其他
 *   - 其他（上交平台管理费）= 收款金额 × 比例（发起前填写，默认 1.5%，可改并记住上次），四舍五入到分
 *   - 备注 = XX项目工程款（XX = 当前账簿项目简称）
 *   - 扣款明细其余 8 项恒为 0；转款用途「往来款」是 OA 表单固定文字，无需填
 *   - 只暂存到 OA 草稿箱，不提交审批（与待发转账 / 委托付款同一铁律）
 *
 * 现有表单字段来源（要求 1「读取现有的表单字段」）：
 *   读本地库最新一张同类单（oa_document + oa_document_field）→ 转入/转出账号与开户行；
 *   申请单位（OA 部门 id + 名称）与备注简称按当前账簿取 config/rules/oa-receipt.json#books
 *   （松岭那条已用历史单 ID0070 核对：19e3deb8… / 示例发电改造项目）。
 *   全库没有同类单时返回 blockers，前端禁用发起并说明原因。
 *
 * 执行链：apply() 只写本地 v3_oa_receipt(pending) + 生成输入 JSON → spawn tools/oa_receipt_fill.js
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
const RULE_FILE = path.join(APP, 'config', 'rules', 'oa-receipt.json');
const FILL_TOOL = path.join(APP, 'tools', 'oa_receipt_fill.js');
const STALE_MIN = 10;                                            // pending 超过 10 分钟无结果 → failed

let spawnImpl = spawn;
function _setSpawnForTest(fn) { spawnImpl = fn || spawn; }

function rules() { return JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')); }

function dirs() {
  const base = process.env.WB_RECEIPT_DIR || path.join(APP, 'data', 'oa_receipt');
  return { base, in: path.join(base, 'in'), results: path.join(base, 'results') };
}

const pad2 = n => String(n).padStart(2, '0');
function today() { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }
function yuanText(cents) { return yuan(cents).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

/** 十进制数 → [BigInt 分子, BigInt 分母]（避免浮点误差；只接受非负普通小数） */
function toFraction(n) {
  const s = String(n == null ? '' : n).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw err('BAD_INPUT', `比例格式不对：${n}（应为非负数字，如 1.5）`);
  const dec = m[2] || '';
  return [BigInt(m[1] + dec), 10n ** BigInt(dec.length)];
}

/**
 * 纯计算：收款金额（分）+ 比例（百分数）→ 其他（分）/ 转出金额（分）/ 大写。
 * 其他 = 收款金额 × 比例，四舍五入到分（BigInt 精确半入，不受浮点影响）。
 */
function computeAmounts(grossCents, ratePercent) {
  const g = Number(grossCents);
  if (!Number.isInteger(g) || g <= 0) throw err('BAD_INPUT', '收款金额必须大于 0（最多两位小数）');
  const [rn, rd] = toFraction(ratePercent);
  if (rn < 0n || rn > rd * 100n) throw err('BAD_INPUT', '管理费比例应在 0–100 之间');
  const num = BigInt(g) * rn;
  const den = rd * 100n;
  const fee = (num * 2n + den) / (den * 2n);      // 四舍五入到分
  const feeCents = Number(fee);
  if (feeCents >= g) throw err('BAD_INPUT', '其他（管理费）不能大于等于收款金额，请检查比例');
  const transferCents = g - feeCents;
  return { grossCents: g, feeRate: Number(ratePercent), feeCents, transferCents, amountUpper: upperOf(transferCents) };
}

/** 本地最新同类单（当前账簿优先，找不到再用全库最新一张兜底账号/开户行） */
function pickLatestDoc(db, bookKey, R) {
  const kw = `%${R.titleKeyword}%`;
  const where = `(process_type = ? OR title LIKE ?)`;
  const order = `ORDER BY IFNULL(business_date,'') DESC, id DESC LIMIT 1`;
  const forBook = db.prepare(`SELECT id, doc_no, fd_id, title, project, business_date FROM oa_document WHERE ${where} AND project = ? ${order}`).get(R.processType, kw, bookKey) || null;
  const any = db.prepare(`SELECT id, doc_no, fd_id, title, project, business_date FROM oa_document WHERE ${where} ${order}`).get(R.processType, kw) || null;
  return { forBook, any };
}

function fieldsOfDoc(db, oaId) {
  const out = {};
  for (const r of db.prepare('SELECT field_name, field_value FROM oa_document_field WHERE oa_id = ?').all(oaId)) {
    if (!(r.field_name in out)) out[r.field_name] = r.field_value;
  }
  return out;
}

function lastRatio(db, bookKey, R) {
  const one = (sql, ...args) => {
    const row = db.prepare(sql).get(...args);
    const v = row && Number(row.fee_rate);
    return Number.isFinite(v) ? v : null;
  };
  return one('SELECT fee_rate FROM v3_oa_receipt WHERE book = ? ORDER BY id DESC LIMIT 1', bookKey)
    ?? one('SELECT fee_rate FROM v3_oa_receipt ORDER BY id DESC LIMIT 1')
    ?? Number(R.defaultRatio);
}

/** 当前账簿的默认表单值（全部只读本地库 + 规则配置，不连 OA） */
function defaultsFor(bookKey, db, R) {
  const bk = (R.books || {})[bookKey];
  if (!bk) throw err('BAD_INPUT', `未知项目（账簿）：${bookKey}`);
  const { forBook, any } = pickLatestDoc(db, bookKey, R);
  const srcDoc = forBook || any;
  const f = srcDoc ? fieldsOfDoc(db, srcDoc.id) : {};
  const accounts = {
    fromBank: f['转出开户行'] || '',
    fromAcct: f['转出账号'] || '',
    toBank: f['转入开户行'] || '',
    toAcct: f['转入账号'] || '',
  };
  const blockers = [];
  if (!accounts.fromBank || !accounts.fromAcct || !accounts.toBank || !accounts.toAcct) {
    blockers.push('没有读到「公司内部资金转帐审批表」历史单的转入/转出账号与开户行，无法自动填表');
  }
  if (!bk.deptId || !bk.unitName) blockers.push(`项目「${bk.short || bookKey}」未配置申请单位/部门，无法自动填表`);
  return {
    book: bookKey,
    bookLabel: bk.short,
    projectName: bk.unitName,
    deptId: bk.deptId,
    remark: `${bk.short}${R.remarkSuffix || '项目工程款'}`,
    date: today(),
    accounts,
    purpose: R.purpose || '往来款',
    defaultRatio: lastRatio(db, bookKey, R),
    ratioRange: R.ratioRange || { min: 0, max: 100 },
    source: srcDoc ? {
      docId: srcDoc.id, docNo: srcDoc.doc_no, docDate: srcDoc.business_date, book: srcDoc.project,
      sameBook: !!forBook, fields: ['转入开户行', '转入账号', '转出开户行', '转出账号'],
    } : null,
    blockers,
  };
}

function recordOut(r) {
  return {
    id: r.id, book: r.book, projectName: r.project_name, deptId: r.dept_id, docDate: r.doc_date,
    grossCents: r.gross_cents, feeRate: r.fee_rate, feeCents: r.fee_cents, transferCents: r.transfer_cents,
    grossText: yuanText(r.gross_cents), feeText: yuanText(r.fee_cents), transferText: yuanText(r.transfer_cents),
    remark: r.remark, status: r.status, oaFdId: r.oa_fd_id || null, oaDocNo: r.oa_doc_no || null,
    error: r.error || null, createdAt: r.created_at, finishedAt: r.finished_at || null,
  };
}

function listRecords(db, book, limit = 30) {
  const rows = book
    ? db.prepare('SELECT * FROM v3_oa_receipt WHERE book = ? ORDER BY id DESC LIMIT ?').all(book, limit)
    : db.prepare('SELECT * FROM v3_oa_receipt ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(recordOut);
}

/** 读结果文件把 pending 收尾（saved/failed），并对超时未回执的标记 failed */
function reconcile(cfg) {
  const c = cfg || load();
  const d = dirs();
  let pend = [];
  const db0 = dbm.open(c, { write: false });
  try { pend = db0.prepare("SELECT id, created_at FROM v3_oa_receipt WHERE status = 'pending' ORDER BY id").all(); }
  finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!pend.length) return;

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
  if (!ups.length) return;
  withWriteTx(db => {
    const up = db.prepare(`UPDATE v3_oa_receipt SET status=?, oa_fd_id=COALESCE(?, oa_fd_id), oa_doc_no=COALESCE(?, oa_doc_no), error=?, finished_at=? WHERE id=? AND status='pending'`);
    const at = now();
    for (const u of ups) {
      up.run(u.status, u.fdId, u.docNo, u.error, at, u.id);
      logOperation(db, { operationType: 'oa_receipt.result', objectType: 'oa_receipt', objectId: String(u.id), before: { status: 'pending' }, after: u });
    }
  });
}

function resolveBook(qBook, R, registry = load().books) {
  const key = contextBook(registry, qBook, R.books || {});
  if (!key) throw err('BAD_INPUT', '账簿未启用或本表单未配置该账簿，请核对项目和默认账簿');
  return key;
}

/** GET /api/v3/oa-receipt/context —— 当前账簿默认值 + 最近发起记录 */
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

/** GET /api/v3/oa-receipt/list —— 最近发起记录（可按 book 过滤） */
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
  const fields = {
    unitId: defaults.deptId || '',
    unitName: defaults.projectName || '',
    date: opts.docDate,
    code: '',
    toBank: defaults.accounts.toBank || '',
    fromBank: defaults.accounts.fromBank || '',
    toAcct: defaults.accounts.toAcct || '',
    fromAcct: defaults.accounts.fromAcct || '',
    amount: yuan(amounts.transferCents),
    amountUpper: amounts.amountUpper,
    remark: opts.remark,
    other: yuan(amounts.feeCents),
  };
  for (const k of (R.zeroFields || [])) fields[k] = '0';
  return {
    fieldIds: F,
    fields,
    meta: {
      book: defaults.book, projectName: defaults.projectName, deptId: defaults.deptId,
      docDate: opts.docDate, remark: opts.remark, purpose: defaults.purpose,
      grossCents: amounts.grossCents, feeRate: amounts.feeRate, feeCents: amounts.feeCents,
      transferCents: amounts.transferCents, amountUpper: amounts.amountUpper,
    },
  };
}

function markFailed(cfg, id, message) {
  try {
    withWriteTx(db => {
      db.prepare(`UPDATE v3_oa_receipt SET status='failed', error=?, finished_at=? WHERE id=? AND status='pending'`).run(String(message).slice(0, 500), now(), id);
      logOperation(db, { operationType: 'oa_receipt.failed', objectType: 'oa_receipt', objectId: String(id), before: { status: 'pending' }, after: { status: 'failed', error: message } });
    });
  } catch (e) { /* 标记失败本身出错不掩盖原始异常 */ }
}

/**
 * POST /api/v3/oa-receipt/apply —— 发起（只暂存 OA 草稿）
 * body: { book, grossCents | grossYuan, feeRate?, docDate?, remark? }
 */
function apply({ body = {}, cfg } = {}) {
  const c = cfg || load();
  const R = rules();
  const b = body || {};
  const book = String(b.book || '').trim();
  if (!book || !(R.books || {})[book]) throw err('BAD_INPUT', '请先在顶栏选择项目（账簿）再发起收款');

  reconcile(c);

  const db0 = dbm.open(c, { write: false });
  let defaults; let busy;
  try {
    busy = db0.prepare("SELECT id FROM v3_oa_receipt WHERE status='pending' AND book=? ORDER BY id DESC LIMIT 1").get(book) || null;
    defaults = defaultsFor(book, db0, R);
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (busy) throw err('BUSY', `上一笔收款（#${busy.id}）还在发起中，请等它完成后刷新再看`);
  if (defaults.blockers.length) throw err('BAD_INPUT', defaults.blockers.join('；'));

  let grossCents = b.grossCents;
  if (grossCents == null && b.grossYuan != null) grossCents = Math.round(Number(b.grossYuan) * 100);
  grossCents = Number(grossCents);
  if (!Number.isInteger(grossCents) || grossCents <= 0) throw err('BAD_INPUT', '请填写大于 0 的收款金额（最多两位小数）');

  const rawRate = (b.feeRate == null || b.feeRate === '') ? defaults.defaultRatio : b.feeRate;
  const amounts = computeAmounts(grossCents, rawRate);

  const docDate = b.docDate != null && String(b.docDate).trim() ? String(b.docDate).trim() : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(docDate) || Number.isNaN(Date.parse(docDate))) throw err('BAD_INPUT', `日期格式应为 YYYY-MM-DD：${docDate}`);
  const remark = b.remark != null && String(b.remark).trim() ? String(b.remark).trim().slice(0, 60) : defaults.remark;

  const payload = buildPayload(defaults, amounts, { docDate, remark }, R);
  const at = now();
  const id = withWriteTx(db => {
    const info = db.prepare(`INSERT INTO v3_oa_receipt
      (book, project_name, dept_id, doc_date, gross_cents, fee_rate, fee_cents, transfer_cents, remark, status, payload_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)`)
      .run(book, defaults.projectName, defaults.deptId, docDate, grossCents, amounts.feeRate, amounts.feeCents, amounts.transferCents, remark, JSON.stringify(payload), at);
    const rid = Number(info.lastInsertRowid);
    logOperation(db, {
      operationType: 'oa_receipt.apply', objectType: 'oa_receipt', objectId: String(rid), before: null,
      after: { book, projectName: defaults.projectName, docDate, grossCents, feeRate: amounts.feeRate, feeCents: amounts.feeCents, transferCents: amounts.transferCents, remark },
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
      grossCents, feeRate: amounts.feeRate, feeCents: amounts.feeCents, transferCents: amounts.transferCents,
      grossText: yuanText(grossCents), feeText: yuanText(amounts.feeCents), transferText: yuanText(amounts.transferCents),
      amountUpper: amounts.amountUpper, remark, status: 'pending', createdAt: at,
    },
    hint: '填表脚本已在后台启动（打开 OA 新增页填表并暂存，约 20–40 秒）。请保持 Chrome 开着 OA，页面会自动刷新结果。',
  };
}

module.exports = {
  context, list, apply, rules, computeAmounts, buildPayload, defaultsFor, reconcile,
  _internals: { dirs, toFraction, pickLatestDoc, fieldsOfDoc, lastRatio, resolveBook, today, yuan },
  _setSpawnForTest,
};
