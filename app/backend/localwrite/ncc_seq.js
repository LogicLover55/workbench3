'use strict';
/**
 * NCC 序时账同步落库（2026-12-20 阶段 1）
 *
 * 链路：
 *   1. 借会话：ensureV1Session()（与余额刷新同一套：共享 ncc_session.json → vendor 副本）；
 *   2. 拉取：node tools/ncc_seq.js pull <book> --periods ... --voucher-state <0|1|''> --out-dir data/ncc_seq
 *            --book "key=PK:名称" --force --json（脚本自动翻页、过滤每期「总计」行）；
 *   3. 归一：千分位字符串 → 分（红字负数保留）；posted 1/0/NULL；防串期（__period 与请求不一致拒写）；
 *   4. 落库：按 (book, period) 事务内全量替换 v3_ncc_seq_line，写 v3_ncc_seq_sync 摘要 + operation_log。
 *
 * 默认只拉「当前账套 + 当月」；也支持 periods 多期（首次回填四簿用）。
 * 安全：只读 NCC + 写 3.0 自己的表；失败如实抛，不返回假成功。测试进程一律拒绝。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const { ensureV1Session } = require('./balance');
const runtime = require('../gateway/runtime');

const APP = path.join(__dirname, '..', '..');
const SEQ_SCRIPT = path.join(APP, 'tools', 'ncc_seq.js');
const OUT_DIR = path.join(APP, 'data', 'ncc_seq');
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 千分位字符串 → 分（与 tools/ncc_seq.js#toCents 同口径） */
function toCents(v) {
  if (v == null || v === '') return 0;
  const s = String(v).replace(/[,，\s]/g, '');
  if (!s || s === '-') return 0;
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** 本地当前期间 'YYYY-MM' */
function currentPeriod(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function detectPosted(row, voucherState) {
  const r = row || {};
  const flag = r.posted != null ? r.posted : (r.voucherState != null ? r.voucherState : (r.checkstate != null ? r.checkstate : (r.signstate != null ? r.signstate : null)));
  if (flag != null && flag !== '') {
    const s = String(flag).toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'y') return 1;
    if (s === '0' || s === 'false' || s === 'no' || s === 'n') return 0;
  }
  return String(voucherState == null ? '0' : voucherState) === '0' ? 1 : null;
}

/**
 * 源行 → v3_ncc_seq_line 行。
 * @returns {{row:object|null, reason:string|null}}
 */
function normalizeRow(r, { book, period, voucherState, fetchedAt }) {
  if (!r) return { row: null, reason: '空行' };
  const pk = r.link && r.link.pk_voucher ? String(r.link.pk_voucher) : '';
  const code = r.subjcode ? String(r.subjcode).trim() : '';
  if (!pk || !code) return { row: null, reason: '总计/合计行（无凭证主键或科目编码）' };
  const p = r.__period ? String(r.__period) : period;
  if (p !== period) return { row: null, reason: `期间不一致（${p} ≠ ${period}）` };
  const lineNo = Number(r.detailindex);
  if (!Number.isInteger(lineNo)) return { row: null, reason: '分录序号缺失' };
  const ts = fetchedAt || now();
  return {
    row: {
      book, period, voucher_pk: pk,
      voucher_no: r.voucherinfo ? String(r.voucherinfo) : null,
      line_no: lineNo,
      biz_date: r.businessdate ? String(r.businessdate).slice(0, 19) : null,
      subject_code: code,
      subject_name: r.subjname ? String(r.subjname) : null,
      summary: r.explanation != null ? String(r.explanation) : null,
      debit_cents: toCents(r.debitlocamount != null && r.debitlocamount !== '' ? r.debitlocamount : r.debitamount),
      credit_cents: toCents(r.creditlocamount != null && r.creditlocamount !== '' ? r.creditlocamount : r.creditamount),
      aux_text: r.assinfo != null ? String(r.assinfo) : null,
      unit_name: r.unitname != null ? String(r.unitname) : null,
      posted: detectPosted(r, voucherState),
      fetched_at: ts,
    },
    reason: null,
  };
}

function normalizeRows(rows, opts) {
  const out = [];
  const skipped = [];
  for (const r of rows || []) {
    const n = normalizeRow(r, opts);
    if (n.row) out.push(n.row); else skipped.push(n.reason);
  }
  return { rows: out, skipped };
}

/** 事务内全量替换某簿某期（先删后插）；返回 {rows, vouchers, debitCents, creditCents} */
function writePeriod(db, book, period, rows, meta = {}) {
  db.prepare('DELETE FROM v3_ncc_seq_line WHERE book=? AND period=?').run(book, period);
  const ins = db.prepare(`INSERT OR REPLACE INTO v3_ncc_seq_line
    (book, period, voucher_pk, voucher_no, line_no, biz_date, subject_code, subject_name, summary, debit_cents, credit_cents, aux_text, unit_name, posted, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const vset = new Set();
  let debit = 0, credit = 0;
  for (const r of rows) {
    ins.run(r.book, r.period, r.voucher_pk, r.voucher_no, r.line_no, r.biz_date, r.subject_code, r.subject_name, r.summary, r.debit_cents, r.credit_cents, r.aux_text, r.unit_name, r.posted, r.fetched_at);
    vset.add(r.voucher_pk); debit += r.debit_cents; credit += r.credit_cents;
  }
  const vouchers = vset.size;
  const syncedAt = meta.syncedAt || now();
  db.prepare(`INSERT INTO v3_ncc_seq_sync (book, period, voucher_state, rows, vouchers, debit_cents, credit_cents, duration_ms, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(book, period) DO UPDATE SET voucher_state=excluded.voucher_state, rows=excluded.rows, vouchers=excluded.vouchers,
      debit_cents=excluded.debit_cents, credit_cents=excluded.credit_cents, duration_ms=excluded.duration_ms, synced_at=excluded.synced_at`)
    .run(book, period, String(meta.voucherState == null ? '0' : meta.voucherState), rows.length, vouchers, debit, credit, meta.durationMs == null ? null : Number(meta.durationMs), syncedAt);
  return { rows: rows.length, vouchers, debitCents: debit, creditCents: credit, syncedAt };
}

/** 读 seq_<key>.json（脚本输出） */
function readSeqFile(key, dir) {
  const f = path.join(dir || OUT_DIR, `seq_${key}.json`);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
}

function runSeqScript(book, { periods, voucherState, timeoutMs = 180000, outDir = OUT_DIR }) {
  if (!fs.existsSync(SEQ_SCRIPT)) throw err('INTERNAL', `序时账脚本不存在：${SEQ_SCRIPT}`);
  const args = [SEQ_SCRIPT, 'pull', book.key, '--periods', periods.join(','), '--voucher-state', String(voucherState == null ? '0' : voucherState),
    '--out-dir', outDir, '--book', `${book.key}=${book.pk}:${book.name || book.key}`, '--force', '--json'];
  const r = spawnSync(process.execPath, args, { cwd: APP, env: { ...process.env }, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  const lines = String(r.stdout || '').trim().split('\n').filter(Boolean);
  let summary = null;
  try { summary = lines.length ? JSON.parse(lines[lines.length - 1]) : null; } catch (_) { summary = null; }
  return {
    ok: r.status === 0 && !!summary && summary.ok !== false,
    timedOut, code: r.status, summary,
    stdout: String(r.stdout || '').slice(-1500),
    stderr: (String(r.stderr || '') + (r.error ? String(r.error.message) : '')).slice(-1200),
  };
}

/**
 * POST /api/settings/ncc-seq/refresh
 * body: { books?: string[], period?: 'YYYY-MM', periods?: string[], voucherState?: '0'|'1'|'' , operator?: string }
 */
async function refreshSeq({ body, _deps } = {}) {
  // 测试进程内禁止连外部系统；仅单测注入 _deps.skipExternalGuard 时放行（并注入假的 runSeqScript）
  if (!(_deps && _deps.skipExternalGuard)) runtime.assertNoExternal();
  const b = body || {};
  const c = cfg();
  const all = (c.books && c.books.books ? c.books.books : []).filter(x => x.pk);
  const keys = Array.isArray(b.books) && b.books.length ? b.books.map(String) : (b.book ? [String(b.book)] : all.map(x => x.key));
  const books = keys.map(k => all.find(x => x.key === k)).filter(Boolean);
  const unknown = keys.filter(k => !all.some(x => x.key === k));
  if (unknown.length) throw err('BOOK_UNKNOWN', `未知账簿：${unknown.join(',')}（可用：${all.map(x => x.key).join('/')}）`);
  if (!books.length) throw err('BOOK_UNKNOWN', '没有可用账簿（books.json 未配置 pk）');

  let periods;
  if (Array.isArray(b.periods) && b.periods.length) periods = [...new Set(b.periods.map(String))];
  else if (b.period) periods = [String(b.period)];
  else periods = [currentPeriod()];
  const bad = periods.filter(p => !PERIOD_RE.test(p));
  if (bad.length) throw err('PARAM_INVALID', `期间格式应为 YYYY-MM：${bad.join(',')}`);
  const voucherState = b.voucherState == null ? '0' : String(b.voucherState);

  const outDir = (_deps && _deps.outDir) || OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  const session = (_deps && _deps.skipSession) ? { skipped: true } : ensureV1Session();
  const run = _deps && typeof _deps.runSeqScript === 'function' ? _deps.runSeqScript : runSeqScript;

  const t0 = Date.now();
  const results = [];
  for (const book of books) {
    const bname = (book.ncc && book.ncc.name) || book.project || book.label || book.key;
    const bcfg = { key: book.key, pk: book.pk, name: bname };
    const r = run(bcfg, { periods, voucherState, outDir });
    const item = { book: book.key, ok: false, periods: [], error: null };
    if (!r || !r.ok) {
      item.error = (r && (r.stderr || r.stdout)) ? String(r.stderr || r.stdout).trim().slice(-400) : '序时账脚本执行失败';
      if (r && r.timedOut) item.error = `拉取超时：${item.error}`;
      results.push(item);
      continue;
    }
    const file = readSeqFile(book.key, outDir);
    if (!file || !Array.isArray(file.rows)) {
      item.error = `脚本输出文件不可读：seq_${book.key}.json`;
      results.push(item);
      continue;
    }
    const perRes = [];
    for (const period of periods) {
      const raw = file.rows.filter(x => x && x.__period === period);
      const fetchedAt = now();
      const norm = normalizeRows(raw, { book: book.key, period, voucherState, fetchedAt });
      const pinfo = (file.periods && file.periods[period]) || {};
      const w = withWriteTx(db => {
        // 2026-12-21 实测：序时账报文不带记账标志，voucherState='0' 实际返回全部凭证（含未记账，
        // 松岭 12 月 45 张里 38 张未记账）；原逻辑把整批记成「已过账」会误导。落库时按本地凭证索引
        // ncc_voucher.posting_status 覆盖（posted→1 / unposted→0 / 本地无记录→保持原值或 NULL 未知）。
        const st = db.prepare('SELECT posting_status FROM ncc_voucher WHERE pk_voucher=?');
        for (const r of norm.rows) {
          const row = st.get(r.voucher_pk);
          if (row && row.posting_status === 'unposted') r.posted = 0;
          else if (row && row.posting_status === 'posted') r.posted = 1;
          else r.posted = null;
        }
        const res = writePeriod(db, book.key, period, norm.rows, { voucherState, durationMs: pinfo.durationMs, syncedAt: fetchedAt });
        logOperation(db, {
          operationType: 'ncc_seq.refresh', objectType: 'v3_ncc_seq_line', objectId: `${book.key}:${period}`,
          after: { book: book.key, period, voucherState, ...res, skipped: norm.skipped.length, durationMs: pinfo.durationMs || null },
          operator: b.operator || 'web',
        });
        return res;
      });
      perRes.push({ period, rows: w.rows, vouchers: w.vouchers, debitCents: w.debitCents, creditCents: w.creditCents, skipped: norm.skipped.length, durationMs: pinfo.durationMs == null ? null : Number(pinfo.durationMs) });
    }
    item.ok = true;
    item.periods = perRes;
    results.push(item);
  }
  const out = {
    voucherState, periods, session,
    elapsedMs: Date.now() - t0,
    results,
    ok: results.every(x => x.ok),
  };
  out.failed = results.filter(x => !x.ok).map(x => `${x.book}: ${x.error}`);
  return out;
}

module.exports = { refreshSeq, normalizeRow, normalizeRows, writePeriod, toCents, currentPeriod, detectPosted, PERIOD_RE, OUT_DIR, _internals: { readSeqFile, runSeqScript } };
