'use strict';
/**
 * NCC 余额抓取 + 落库：POST /api/finance/refresh、POST /api/compare/refresh-balance
 *
 * 为什么单独做这一条（而不是接 sync.daily）：
 *   syncDaily 只抓 OA / 易税 / NCC 凭证索引，全文件没有任何余额逻辑。把这两个按钮接到 sync.daily，
 *   就成了"点了返回成功、余额一点没变"的新假成功。余额必须自己抓、自己落。
 *
 * 链路（与 2.1 完全一致，只是把子进程 + 入库收进 3.0）：
 *   1. 借会话：本机调试 Chrome(9222) 上已登录的 NCC 标签页 → ~/.workbuddy/.../ncc_session.json
 *      （运维通道 backend/ops/ncc-session.js 已实现，这里只做"把共享会话同步到 v1 vendor 目录"）
 *   2. 抓取：node backend/fetchers/v1/ncc_balance.js <book> <year> <month>
 *      → 写 backend/fetchers/v1/data/balance_<book>.json（同时顺手抓 aux_<book>.json）
 *   3. 归一化：口径照抄 2.1 normalizers/ncc.js#normalizeBalance / normalizeAux
 *      **金额只取本位币字段 `<field>locamount`**，原币字段恒为空串（2026-11-02 踩过：只读原币 → 全 0）
 *   4. 落库：ncc_balance 按 (book,fiscal_year,period) 全量替换（先删后插，2026-12-21 起）；
 *      ncc_balance_aux 按类型**全量替换**（2.1 2026-11-23 修过：纯 upsert 会留残行，催票清单虚增）
 *
 * 安全：只是 NCC 只读查询 + 写 3.0 自己的余额表；失败一律如实抛，不静默跳过、不返回假成功。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const S = require('./syncDaily');

const APP = path.join(__dirname, '..', '..');
const V1 = path.join(APP, 'backend', 'fetchers', 'v1');
const V1_DATA = path.join(V1, 'data');
const VENDOR_API = path.join(APP, 'vendor', 'skills', 'ncc-voucher-entry', 'ncc_api');

/** 元 → 分（复用同步里的实现，容忍千分位/货币符号/空串） */
const toCents = v => S._internals.toCents(v);

function readJson(f, dft = null) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dft; }
}

/**
 * 把共享会话同步到 v1 vendor 目录。
 * v1 的 client.js 只读 `path.join(__dirname,'ncc_session.json')`（vendor 副本），不认 NCC_API_DIR；
 * 而会话文件由运维通道写在 ~/.workbuddy/skills/.../ncc_api/。不抄这一份，脚本必定报"无 ncc_session.json"。
 */
function ensureV1Session() {
  const apiDir = process.env.NCC_API_DIR || require('../lib/selfpaths').nccApiDir();
  const shared = path.join(apiDir, 'ncc_session.json');
  const dest = path.join(VENDOR_API, 'ncc_session.json');
  if (!fs.existsSync(shared)) {
    throw err('NCC_SESSION', `NCC 会话不可用（先在设置页点「刷新 NCC 会话」）：找不到 ${shared}`);
  }
  const s1 = fs.statSync(shared);
  const s2 = fs.existsSync(dest) ? fs.statSync(dest) : null;
  let copied = false;
  if (!s2 || s1.mtimeMs > s2.mtimeMs) { fs.copyFileSync(shared, dest); copied = true; }
  const ageMin = Math.round((Date.now() - s1.mtimeMs) / 60000);
  return { copied, ageMin, from: shared, to: dest };
}

/** 源报文里原币字段恒为空串，金额只在本位币字段；两个都试（非 CNY 账簿/旧快照可能只有原币） */
function locAmount(row, field) {
  const loc = row[`${field}locamount`];
  if (loc != null && loc !== '') return loc;
  return row[`${field}amount`];
}

/** balance_<book>.json → 标准余额行（口径同 2.1 normalizers/ncc.js#normalizeBalance） */
function normalizeBalance(j, book, period) {
  const year = Number(String(period).slice(0, 4));
  const rows = [];
  for (const r of (j && j.rows) || []) {
    const code = r.link && r.link.acccode ? String(r.link.acccode) : (r.acccode ? String(r.acccode) : null);
    if (!code) continue;
    rows.push({
      book, fiscalYear: year, period, subjectCode: code,
      subjectName: r.accname || null,
      initDebitCents: toCents(locAmount(r, 'initdebit')) || 0,
      initCreditCents: toCents(locAmount(r, 'initcredit')) || 0,
      debitCents: toCents(locAmount(r, 'debit')) || 0,
      creditCents: toCents(locAmount(r, 'credit')) || 0,
      endDebitCents: toCents(locAmount(r, 'enddebit')) || 0,
      endCreditCents: toCents(locAmount(r, 'endcredit')) || 0,
      asOf: j.asOf || null,
      pulledAt: j.pulledAt || null,
    });
  }
  return rows;
}

/** aux_<book>.json → 标准辅助余额行（staff / ap / apCredit / apGross 四类） */
function normalizeAux(j, book) {
  const out = [];
  if (!j) return { rows: out, types: [] };
  const year = j.year ? Number(j.year) : null;
  const period = j.year && j.month ? `${j.year}-${String(j.month).padStart(2, '0')}` : null;
  const buckets = [['staff', j.staff], ['ap', j.ap], ['apCredit', j.apCredit], ['apGross', j.apGross]];
  const types = [];
  for (const [auxType, list] of buckets) {
    if (!Array.isArray(list)) continue;
    types.push(auxType);
    for (const r of list) {
      out.push({
        book, fiscalYear: year, period, auxType,
        subjectCode: r.subjectCode || r.subject || null,
        auxName: r.name || r.auxName || r.person || null,
        initCents: toCents(r.initAmount != null ? r.initAmount : r.init) || 0,
        debitCents: toCents(r.debitAmount != null ? r.debitAmount : r.debit) || 0,
        creditCents: toCents(r.creditAmount != null ? r.creditAmount : r.credit) || 0,
        endCents: toCents(r.endAmount != null ? r.endAmount : r.end) || 0,
        direction: r.direction || null,
        asOf: j.asOf ? String(j.asOf).slice(0, 10) : null,
        pulledAt: j.pulledAt || null,
      });
    }
  }
  return { rows: out, types };
}

function upsertBalances(db, rows) {
  if (!rows || !rows.length) return { inserted: 0, updated: 0, deleted: 0 };
  const ts = now();
  // 2026-12-21 实测修复：同一 (book, 年, 期间) 以本次抓取快照为准全量替换（先删后插）。
  // 原来只增改不删除：NCC 余额表后来不再返回的科目（如松岭 2026-11 的 1004/100401，
  // 旧快照 11-12 有、12-21 重拉已无）会永远留在 ncc_balance，勾稽必差 15,520。
  const keys = new Map();
  for (const r of rows) keys.set(`${r.book}|${r.fiscalYear}|${r.period}`, { book: r.book, y: r.fiscalYear, p: r.period });
  let deleted = 0;
  const del = db.prepare('DELETE FROM ncc_balance WHERE book=? AND fiscal_year=? AND period=?');
  for (const k of keys.values()) {
    const d = del.run(k.book, k.y, k.p);
    deleted += Number(d && d.changes ? d.changes : 0);
  }
  const ins = db.prepare(`INSERT INTO ncc_balance
      (book,fiscal_year,period,subject_code,subject_name,direction,init_debit_cents,init_credit_cents,
       debit_cents,credit_cents,end_debit_cents,end_credit_cents,as_of,pulled_at)
      VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,?,?)`);
  for (const r of rows) {
    ins.run(r.book, r.fiscalYear, r.period, r.subjectCode, r.subjectName,
      r.initDebitCents, r.initCreditCents, r.debitCents, r.creditCents,
      r.endDebitCents, r.endCreditCents, r.asOf, r.pulledAt || ts);
  }
  return { inserted: rows.length, updated: 0, deleted };
}

function upsertAux(db, rows, { book, period, replaceTypes }) {
  let inserted = 0, updated = 0, deleted = 0;
  const ts = now();
  for (const t of replaceTypes || []) {
    const r = db.prepare('DELETE FROM ncc_balance_aux WHERE book=? AND period=? AND aux_type=?').run(book, period, t);
    deleted += Number(r && r.changes ? r.changes : 0);
  }
  const get = db.prepare(`SELECT id FROM ncc_balance_aux WHERE book=? AND IFNULL(fiscal_year,0)=? AND IFNULL(period,'')=?
      AND IFNULL(subject_code,'')=? AND aux_type=? AND IFNULL(aux_name,'')=?`);
  const upd = db.prepare(`UPDATE ncc_balance_aux SET init_cents=?,debit_cents=?,credit_cents=?,end_cents=?,direction=?,as_of=?,pulled_at=? WHERE id=?`);
  const ins = db.prepare(`INSERT INTO ncc_balance_aux
      (book,fiscal_year,period,subject_code,aux_type,aux_name,init_cents,debit_cents,credit_cents,end_cents,direction,as_of,pulled_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) {
    const ex = get.get(r.book, r.fiscalYear || 0, r.period || '', r.subjectCode || '', r.auxType, r.auxName || '');
    if (ex) {
      upd.run(r.initCents, r.debitCents, r.creditCents, r.endCents, r.direction, r.asOf, r.pulledAt || ts, ex.id);
      updated++;
    } else {
      ins.run(r.book, r.fiscalYear, r.period, r.subjectCode, r.auxType, r.auxName,
        r.initCents, r.debitCents, r.creditCents, r.endCents, r.direction, r.asOf, r.pulledAt || ts);
      inserted++;
    }
  }
  return { inserted, updated, deleted };
}

function runBalanceScript(book, year, month, timeoutMs = 180000) {
  const file = path.join(V1, 'ncc_balance.js');
  if (!fs.existsSync(file)) throw err('BALANCE_SCRIPT_MISSING', `余额脚本不存在：${file}`);
  const r = spawnSync(process.execPath, [file, book, String(year), String(month).padStart(2, '0')], {
    cwd: V1, env: { ...process.env, NCC_API_DIR: path.dirname(path.join(VENDOR_API, 'x')) },
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
  });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  const ok = r.status === 0;
  return {
    ok, timedOut, code: r.status,
    stdout: String(r.stdout || '').slice(-2000),
    stderr: (String(r.stderr || '') + (r.error ? String(r.error.message) : '')).slice(-1500),
  };
}

/**
 * @param {{body?:object}} req
 * body: { books?: string[], period?: 'YYYY-MM', apply?: boolean }
 */
async function refreshBalances({ body }) {
  const b = body || {};
  const c = cfg();
  const allBooks = (c.books && c.books.books ? c.books.books : []).map(x => x.key);
  const books = Array.isArray(b.books) && b.books.length ? b.books.map(String) : allBooks;
  const unknown = books.filter(k => !allBooks.includes(k));
  if (unknown.length) throw err('BOOK_UNKNOWN', `未知账簿：${unknown.join(',')}（可用：${allBooks.join('/')}）`);

  const period = String(b.period || '').match(/^\d{4}-\d{2}$/) ? String(b.period) : now().slice(0, 7);
  const year = Number(period.slice(0, 4));
  const month = period.slice(5, 7);

  // 会话：先确认可用，再逐本抓（不逐本重复报同一个会话错）
  const session = ensureV1Session();

  const out = { period, books, session, results: [], totals: { inserted: 0, updated: 0, auxInserted: 0, auxDeleted: 0 } };
  for (const book of books) {
    const t0 = Date.now();
    const run = runBalanceScript(book, year, month);
    if (!run.ok) {
      out.results.push({ book, ok: false, ms: Date.now() - t0, error: (run.stderr || run.stdout || '抓取失败').trim().slice(-500), timedOut: run.timedOut });
      continue;
    }
    const balFile = path.join(V1_DATA, `balance_${book}.json`);
    const j = readJson(balFile);
    if (!j || !Array.isArray(j.rows) || !j.rows.length) {
      out.results.push({ book, ok: false, ms: Date.now() - t0, error: `抓取返回空或文件不可读：${balFile}` });
      continue;
    }
    // 防串期：脚本可能因参数问题返回别的期间，期间不符直接拒，不写库
    if (String(j.year) !== String(year) || String(j.month).padStart(2, '0') !== month) {
      out.results.push({ book, ok: false, ms: Date.now() - t0, error: `返回期间 ${j.year}-${j.month} 与请求 ${period} 不一致，拒绝写入` });
      continue;
    }
    const rows = normalizeBalance(j, book, period);
    if (!rows.length) { out.results.push({ book, ok: false, ms: Date.now() - t0, error: '归一化后 0 行（源报文缺科目编码）' }); continue; }

    const aux = normalizeAux(readJson(path.join(V1_DATA, `aux_${book}.json`)), book);

    const w = withWriteTx(db => {
      const r1 = upsertBalances(db, rows);
      const r2 = aux.rows.length ? upsertAux(db, aux.rows, { book, period, replaceTypes: aux.types }) : { inserted: 0, updated: 0, deleted: 0 };
      logOperation(db, {
        operationType: 'balance.refresh', objectType: 'ncc_balance', objectId: `${book}:${period}`,
        after: { book, period, rows: rows.length, ...r1, aux: r2, asOf: j.asOf || null, pulledAt: j.pulledAt || null },
        operator: b.operator || 'web',
      });
      return { ...r1, aux: r2 };
    });
    out.totals.inserted += w.inserted; out.totals.updated += w.updated; out.totals.deleted = (out.totals.deleted || 0) + (w.deleted || 0);
    out.totals.auxInserted += w.aux.inserted; out.totals.auxDeleted += w.aux.deleted;
    out.results.push({
      book, ok: true, ms: Date.now() - t0, rows: rows.length, asOf: j.asOf || null,
      inserted: w.inserted, updated: w.updated, deleted: w.deleted || 0, aux: w.aux,
    });
  }
  out.ok = out.results.every(x => x.ok);
  out.failed = out.results.filter(x => !x.ok).map(x => `${x.book}: ${x.error}`);
  return out;
}

module.exports = { refreshBalances, normalizeBalance, normalizeAux, ensureV1Session, _internals: { toCents, locAmount, upsertBalances } };
