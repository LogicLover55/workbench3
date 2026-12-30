'use strict';
/**
 * 序时账只读查询（2026-12-20 阶段 1 摘要；阶段 2 追加 lines 五条件查询 + 勾稽）
 *
 * 只读 v3_ncc_seq_line / v3_ncc_seq_sync / ncc_balance，不联网、不写库。
 *   summary(q)   每簿每期同步摘要；带 book 时附最新一期的勾稽结论
 *   lines(q)     序时账查询页（§3.8）：期间 / 科目（编码前缀或名称关键字）/ 摘要（空格 AND，-词 排除）/
 *                辅助核算（__none__ = 未挂辅助）/ 金额（= ≥ ≤ between，借/贷/任一）；全部 AND
 *   reconcile(q) 勾稽：Σ序时账(末级科目) vs ncc_balance（含未记账口径）按科目与合计对平
 */
const { rt } = require('./_runtime');

const SORTABLE = {
  biz_date: 'biz_date', period: 'period', voucher_no: 'voucher_no', subject_code: 'subject_code',
  debit_cents: 'debit_cents', credit_cents: 'credit_cents', line_no: 'line_no', id: 'id',
};
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function toInt(v, dft) { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : dft; }
function likeEsc(s) { return String(s).replace(/[\\%_]/g, m => '\\' + m); }

function summary(q = {}) {
  const db = rt().db;
  const book = q.book ? String(q.book) : null;
  let rows = [];
  try {
    rows = db.prepare(`SELECT book, period, voucher_state, rows, vouchers, debit_cents, credit_cents, duration_ms, synced_at FROM v3_ncc_seq_sync ${book ? 'WHERE book=?' : ''} ORDER BY book, period`).all(...(book ? [book] : []));
  } catch (e) { rows = []; }
  const items = rows.map(r => ({
    book: r.book, period: r.period, voucherState: r.voucher_state,
    rows: r.rows, vouchers: r.vouchers,
    debitCents: r.debit_cents, creditCents: r.credit_cents, diffCents: r.debit_cents - r.credit_cents,
    durationMs: r.duration_ms, syncedAt: r.synced_at,
  }));
  const total = items.reduce((a, x) => ({ rows: a.rows + x.rows, vouchers: a.vouchers + x.vouchers, debitCents: a.debitCents + x.debitCents, creditCents: a.creditCents + x.creditCents }), { rows: 0, vouchers: 0, debitCents: 0, creditCents: 0 });
  const out = { checkedAt: new Date().toISOString(), items, total };
  if (book) {
    const mine = items.filter(x => x.book === book);
    out.periods = mine.map(x => x.period);
    out.latest = mine.length ? mine[mine.length - 1].period : null;
    if (out.latest) { try { out.reconcile = reconcileBookPeriod(db, book, out.latest); } catch (e) { out.reconcile = null; } }
  }
  return out;
}

/**
 * 序时账查询（§3.8）
 * q: book, period | periods | period_from/period_to, subject + subject_mode(auto|code|name),
 *    summary, aux, amount(分) + amount_op(=|>=|<=|between) + amount_to + amount_side(debit|credit|either),
 *    posted(1|0|null), red(1), summary_empty(1), voucher_pk, page, pageSize, sort, dir
 */
function lines(q = {}) {
  const db = rt().db;
  const book = String(q.book || '').trim();
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  const where = ['book = ?'];
  const params = [book];

  if (q.periods) {
    const arr = String(q.periods).split(',').map(s => s.trim()).filter(Boolean);
    if (arr.length) { where.push(`period IN (${arr.map(() => '?').join(',')})`); params.push(...arr); }
  } else if (q.period) {
    where.push('period = ?'); params.push(String(q.period));
  }
  if (q.period_from) { where.push('period >= ?'); params.push(String(q.period_from)); }
  if (q.period_to) { where.push('period <= ?'); params.push(String(q.period_to)); }
  if (q.voucher_pk) { where.push('voucher_pk = ?'); params.push(String(q.voucher_pk)); }

  const subject = String(q.subject || '').trim();
  if (subject) {
    const mode = q.subject_mode === 'code' ? 'code' : (q.subject_mode === 'name' ? 'name' : (/^\d+$/.test(subject) ? 'code' : 'name'));
    if (mode === 'code') { where.push("subject_code LIKE ? ESCAPE '\\'"); params.push(likeEsc(subject) + '%'); }
    else { where.push("IFNULL(subject_name,'') LIKE ? ESCAPE '\\'"); params.push('%' + likeEsc(subject) + '%'); }
  }

  const sm = String(q.summary || '').trim();
  if (sm) {
    for (const tok of sm.split(/\s+/).filter(Boolean)) {
      if (tok.startsWith('-') && tok.length > 1) { where.push("IFNULL(summary,'') NOT LIKE ? ESCAPE '\\'"); params.push('%' + likeEsc(tok.slice(1)) + '%'); }
      else { where.push("IFNULL(summary,'') LIKE ? ESCAPE '\\'"); params.push('%' + likeEsc(tok) + '%'); }
    }
  }
  if (String(q.summary_empty || '') === '1') where.push("(summary IS NULL OR TRIM(summary) = '')");

  const aux = String(q.aux || '').trim();
  if (aux) {
    if (aux === '__none__' || aux === '无辅助') where.push("(aux_text IS NULL OR TRIM(aux_text) = '')");
    else { where.push("IFNULL(aux_text,'') LIKE ? ESCAPE '\\'"); params.push('%' + likeEsc(aux) + '%'); }
  }

  const amountRaw = q.amount;
  if (amountRaw != null && amountRaw !== '') {
    const amt = toInt(amountRaw, NaN);
    if (Number.isFinite(amt)) {
      const op = String(q.amount_op || '=');
      const side = String(q.amount_side || 'either');
      const cols = side === 'debit' ? ['debit_cents'] : (side === 'credit' ? ['credit_cents'] : ['debit_cents', 'credit_cents']);
      const toRaw = q.amount_to;
      const to = toRaw != null && toRaw !== '' ? toInt(toRaw, NaN) : NaN;
      const cmpOne = (c) => {
        if (op === '>=' || op === 'gte') return { sql: `${c} >= ?`, ps: [amt] };
        if (op === '<=' || op === 'lte') return { sql: `${c} <= ?`, ps: [amt] };
        if (op === 'between' && Number.isFinite(to)) {
          const lo = Math.min(amt, to), hi = Math.max(amt, to);
          return { sql: `(${c} >= ? AND ${c} <= ?)`, ps: [lo, hi] };
        }
        return { sql: `${c} = ?`, ps: [amt] };
      };
      const parts = cols.map(c => cmpOne(c));
      where.push('(' + parts.map(p => p.sql).join(' OR ') + ')');
      for (const p of parts) params.push(...p.ps);
    }
  }
  if (String(q.red || '') === '1') where.push('(debit_cents < 0 OR credit_cents < 0)');

  const posted = String(q.posted == null ? '' : q.posted);
  if (posted === '1' || posted === '0') { where.push('posted = ?'); params.push(Number(posted)); }
  else if (posted === 'null' || posted === 'unknown') where.push('posted IS NULL');

  const w = where.join(' AND ');
  try { db.prepare('SELECT 1 FROM v3_ncc_seq_line LIMIT 1').get(); } catch (e) {
    // 老库尚未执行迁移 0020：不报 500，明确告诉页面还没建表
    return {
      rows: [], total: 0, pages: 1, page: Math.max(1, toInt(q.page, 1)), pageSize: 50,
      totals: { debitCents: 0, creditCents: 0, diffCents: 0, rows: 0, vouchers: 0 },
      pageTotals: { debitCents: 0, creditCents: 0, rows: 0 },
      applied: { book }, asOf: new Date().toISOString(), syncedAt: null,
      note: '序时账表尚未建立：请先执行数据库迁移并刷新序时账',
    };
  }
  const agg = db.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT voucher_pk) v, IFNULL(SUM(debit_cents),0) d, IFNULL(SUM(credit_cents),0) c FROM v3_ncc_seq_line WHERE ${w}`).get(...params);
  const total = Number(agg.n) || 0;

  let pageSize = toInt(q.pageSize, 50);
  if (pageSize <= 0 || pageSize > 5000) pageSize = 50;
  const page = Math.max(1, toInt(q.page, 1));
  const sortKey = SORTABLE[String(q.sort || '')] || 'id';
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const order = sortKey === 'id' ? `id ${dir}` : `${sortKey} ${dir}, id ASC`;
  const rows = db.prepare(`SELECT id, book, period, voucher_pk, voucher_no, line_no, biz_date, subject_code, subject_name, summary, debit_cents, credit_cents, aux_text, unit_name, posted, fetched_at
    FROM v3_ncc_seq_line WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize)
    .map(r => ({
      id: r.id, book: r.book, period: r.period, voucherPk: r.voucher_pk, voucherNo: r.voucher_no, lineNo: r.line_no,
      bizDate: r.biz_date, subjectCode: r.subject_code, subjectName: r.subject_name, summary: r.summary,
      debitCents: r.debit_cents, creditCents: r.credit_cents, auxText: r.aux_text, unitName: r.unit_name, posted: r.posted, fetchedAt: r.fetched_at,
    }));
  const pages = pageSize > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const pageTotals = rows.reduce((a, r) => ({ debitCents: a.debitCents + (r.debitCents || 0), creditCents: a.creditCents + (r.creditCents || 0), rows: a.rows + 1 }), { debitCents: 0, creditCents: 0, rows: 0 });
  let syncedAt = null;
  try {
    const s = db.prepare('SELECT MAX(synced_at) t FROM v3_ncc_seq_sync WHERE book=?').get(book);
    syncedAt = s ? s.t : null;
  } catch (e) { syncedAt = null; }
  return {
    rows, total, pages, page, pageSize,
    totals: { debitCents: Number(agg.d) || 0, creditCents: Number(agg.c) || 0, diffCents: (Number(agg.d) || 0) - (Number(agg.c) || 0), rows: total, vouchers: Number(agg.v) || 0 },
    pageTotals,
    applied: { book, period: q.period || null, periods: q.periods || null, subject: subject || null, summary: sm || null, aux: aux || null, amount: amountRaw == null || amountRaw === '' ? null : toInt(amountRaw, null), amountOp: q.amount_op || null, amountSide: q.amount_side || null, posted: posted || null, red: String(q.red || '') === '1' || undefined, summaryEmpty: String(q.summary_empty || '') === '1' || undefined, voucherPk: q.voucher_pk || null, sort: sortKey, dir },
    asOf: new Date().toISOString(), syncedAt,
  };
}

/**
 * 勾稽：同一簿同一期，序时账（按科目汇总）对比 ncc_balance（含未记账口径，末级科目）。
 * 余额表含父子层级：只取末级科目（编码不是任何其他科目编码的前缀）参与合计。
 */
function reconcileBookPeriod(db, book, period) {
  // 2026-12-21 实测修复：余额表末尾有「总计」汇总行（subject_code='总计'），它不是科目也不是末级，
  // 之前被当成末级计入 → 合计翻倍、每期必多 1 个差异。这里只取数字开头的真实科目行。
  const bal = db.prepare("SELECT subject_code, subject_name, debit_cents, credit_cents FROM ncc_balance WHERE book=? AND period=? AND subject_code GLOB '[0-9]*'").all(book, period);
  const codes = bal.map(r => String(r.subject_code));
  const isLeaf = c => !codes.some(o => o !== c && o.startsWith(c));
  const leaf = bal.filter(r => isLeaf(String(r.subject_code)));
  const seq = db.prepare('SELECT subject_code, SUM(debit_cents) d, SUM(credit_cents) c, COUNT(*) n FROM v3_ncc_seq_line WHERE book=? AND period=? GROUP BY subject_code').all(book, period);
  const seqMap = new Map(seq.map(r => [String(r.subject_code), { d: Number(r.d) || 0, c: Number(r.c) || 0, n: Number(r.n) || 0 }]));
  const balMap = new Map(leaf.map(r => [String(r.subject_code), { d: Number(r.debit_cents) || 0, c: Number(r.credit_cents) || 0, name: r.subject_name }]));
  const keys = new Set([...seqMap.keys(), ...balMap.keys()]);
  const diffs = [];
  let balD = 0, balC = 0, seqD = 0, seqC = 0;
  for (const r of leaf) { balD += Number(r.debit_cents) || 0; balC += Number(r.credit_cents) || 0; }
  for (const s of seq) { seqD += Number(s.d) || 0; seqC += Number(s.c) || 0; }
  for (const k of keys) {
    const a = seqMap.get(k) || { d: 0, c: 0 };
    const b = balMap.get(k) || { d: 0, c: 0 };
    if (a.d !== b.d || a.c !== b.c) diffs.push({ subjectCode: k, subjectName: (balMap.get(k) || {}).name || null, seqDebit: a.d, seqCredit: a.c, balDebit: b.d, balCredit: b.c, diffDebit: a.d - b.d, diffCredit: a.c - b.c });
  }
  diffs.sort((x, y) => (Math.abs(y.diffDebit) + Math.abs(y.diffCredit)) - (Math.abs(x.diffDebit) + Math.abs(x.diffCredit)));
  return {
    book, period,
    balanceRows: bal.length, leafCount: leaf.length, seqRows: seq.reduce((a, x) => a + (Number(x.n) || 0), 0),
    totals: { seqDebit: seqD, seqCredit: seqC, balDebit: balD, balCredit: balC, diffDebit: seqD - balD, diffCredit: seqC - balC },
    diffCount: diffs.length,
    ok: diffs.length === 0 && seqD === balD && seqC === balC && leaf.length > 0,
    samples: diffs.slice(0, 10),
  };
}

function reconcile(q = {}) {
  const db = rt().db;
  const book = String(q.book || '').trim();
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  let period = q.period ? String(q.period) : null;
  if (period && !PERIOD_RE.test(period)) { const e = new Error('期间格式应为 YYYY-MM'); e.code = 'PARAM_INVALID'; throw e; }
  if (!period) {
    try { const r = db.prepare('SELECT MAX(period) p FROM v3_ncc_seq_sync WHERE book=?').get(book); period = r ? r.p : null; } catch (e) { period = null; }
  }
  if (!period) return { book, period: null, ok: false, note: '该账簿还没有同步过序时账', diffCount: 0, samples: [] };
  try { return reconcileBookPeriod(db, book, period); } catch (e) {
    return { book, period, ok: false, note: '勾稽暂时算不了：' + String(e.message || e).slice(0, 120), diffCount: 0, samples: [] };
  }
}

module.exports = { summary, lines, reconcile, reconcileBookPeriod, SORTABLE, PERIOD_RE };
