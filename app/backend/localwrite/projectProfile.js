'use strict';
/**
 * 项目档案（合同档案）本地写 —— 2026-12-20 阶段 3
 *
 *   PUT  /api/v3/project-profile            保存（computeProfile 校验 → version+1 → 历史快照 → operation_log）
 *   POST /api/v3/project-profile/restore    以旧版本恢复（生成新版本，不删历史）
 *   POST /api/v3/project-profile/copy       新建账套时克隆档案
 *   POST /api/v3/project-profile/safety-fill 从序时账带入安措费已支付/已使用（只读汇总，不写库；前端确认后随保存提交）
 *
 * 只写 3.0 自己的表，不走网关/outbox；baseVersion 与当前版本不一致 → 409 CONFLICT_VERSION。
 */
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const R = require('../domain/rules/projectProfile');

function bookKeys() {
  const c = cfg();
  return (c.books && c.books.books ? c.books.books : []).map(x => x.key);
}
function assertBook(book) {
  const b = String(book || '').trim();
  if (!b) throw err('PARAM_INVALID', '缺少账簿（book）');
  const keys = bookKeys();
  if (keys.length && !keys.includes(b)) throw err('BOOK_UNKNOWN', `未知账簿：${b}（可用：${keys.join('/')}）`);
  return b;
}

function getRow(db, book) { return db.prepare('SELECT * FROM v3_project_profile WHERE book=?').get(book); }

/** 在已开启的事务里保存（save/restore/copy 共用） */
function saveInTx(db, book, input, { operator = 'web', baseVersion } = {}) {
  const old = getRow(db, book);
  if (old && baseVersion != null && baseVersion !== '' && Number(baseVersion) !== Number(old.version)) {
    throw err('CONFLICT_VERSION', `档案已被其他窗口修改（当前版本 ${old.version}，你提交的是 ${baseVersion}），请刷新后再保存`);
  }
  if (!old && baseVersion != null && baseVersion !== '' && Number(baseVersion) !== 0) {
    throw err('CONFLICT_VERSION', '档案不存在或已被重置，请刷新后再保存');
  }
  const c = R.computeProfile(input);
  if (c.errors.length) {
    const e = err('PARAM_INVALID', c.errors[0], { blockers: c.errors });
    e.warnings = c.warnings;
    throw e;
  }
  const oldP = old ? R.fromRow(old) : null;
  const newVersion = old ? Number(old.version) + 1 : 1;
  const ts = now();
  const snapshot = Object.assign({}, c.normalized);
  const colVals = R.toColValues(snapshot);
  const cols = Object.keys(colVals);
  if (old) {
    const setSql = cols.map(cn => `${cn}=?`).join(',');
    db.prepare(`UPDATE v3_project_profile SET version=?, ${setSql}, updated_by=?, updated_at=? WHERE book=?`).run(newVersion, ...cols.map(cn => colVals[cn]), operator, ts, book);
  } else {
    db.prepare(`INSERT INTO v3_project_profile (book, version, ${cols.join(',')}, updated_by, updated_at) VALUES (?,?,${cols.map(() => '?').join(',')},?,?)`).run(book, newVersion, ...cols.map(cn => colVals[cn]), operator, ts);
  }
  const changed = oldP ? Object.keys(R.COLUMN_OF).filter(k => JSON.stringify(oldP[k]) !== JSON.stringify(snapshot[k])) : Object.keys(R.COLUMN_OF);
  db.prepare('INSERT OR REPLACE INTO v3_project_profile_history (book, version, snapshot_json, changed_fields, changed_by, changed_at) VALUES (?,?,?,?,?,?)')
    .run(book, newVersion, JSON.stringify(snapshot), JSON.stringify(changed), operator, ts);
  logOperation(db, { operationType: 'project_profile.update', objectType: 'v3_project_profile', objectId: book, before: oldP, after: snapshot, operator });
  return { book, version: newVersion, changedFields: changed, warnings: c.warnings };
}

function save({ body }) {
  const b = body || {};
  const input = (b.profile && typeof b.profile === 'object') ? b.profile : b;
  const book = assertBook(b.book || input.book);
  const operator = b.operator || 'web';
  const baseVersion = b.baseVersion != null ? b.baseVersion : input.baseVersion;
  return withWriteTx(db => saveInTx(db, book, input, { operator, baseVersion }));
}

function restore({ body }) {
  const b = body || {};
  const book = assertBook(b.book);
  const version = Number(b.version);
  if (!Number.isInteger(version) || version < 1) throw err('PARAM_INVALID', '缺少要恢复的版本号（version）');
  const operator = b.operator || 'web';
  return withWriteTx(db => {
    const h = db.prepare('SELECT snapshot_json FROM v3_project_profile_history WHERE book=? AND version=?').get(book, version);
    if (!h) throw err('NOT_FOUND', `找不到 ${book} 的第 ${version} 版档案`);
    let snap = null;
    try { snap = JSON.parse(h.snapshot_json); } catch (e) { snap = null; }
    if (!snap) throw err('PARAM_INVALID', '历史快照损坏，无法恢复');
    const cur = getRow(db, book);
    return saveInTx(db, book, snap, { operator, baseVersion: cur ? cur.version : 0 });
  });
}

function copy({ body }) {
  const b = body || {};
  const fromBook = assertBook(b.fromBook);
  const toBook = assertBook(b.toBook);
  if (fromBook === toBook) throw err('PARAM_INVALID', '源账套与目标账套相同');
  const operator = b.operator || 'web';
  return withWriteTx(db => {
    const src = getRow(db, fromBook);
    if (!src) throw err('NOT_FOUND', `源账套 ${fromBook} 还没有档案`);
    if (getRow(db, toBook)) throw err('CONFLICT_VERSION', `目标账套 ${toBook} 已有档案，不覆盖`);
    return saveInTx(db, toBook, R.fromRow(src), { operator, baseVersion: 0 });
  });
}

const SAFETY_RE = /安措|安全文明/;
/**
 * 从序时账带入安措费已支付 / 已使用（best-effort）：
 *   已支付 = 摘要或科目名含「安措 / 安全文明」的付款类科目（1001 库存现金 / 1002 银行存款 / 1005 内部往来 / 1012 其他货币资金）贷方累计
 *   已使用 = 5501* 成本科目下 科目名或摘要含「安措 / 安全文明」的借方累计（含未记账，红字为负借）
 * 只读汇总，不写库；前端确认后随保存提交。
 */
function safetyFill({ body }) {
  const b = body || {};
  const book = assertBook(b.book);
  const at = now();
  const out = { book, paidCents: 0, usedCents: 0, matchedRows: 0, paidRows: 0, usedRows: 0, at, note: null };
  const db = require('../repo/db').open(cfg(), { write: false });
  try {
    try { db.prepare('SELECT 1 FROM v3_ncc_seq_line LIMIT 1').get(); } catch (e) {
      out.note = '序时账表尚未建立：请先执行数据库迁移并刷新序时账；当前按 0 返回，请手工填写';
      return out;
    }
    const hit = "(IFNULL(subject_name,'') LIKE '%安措%' OR IFNULL(subject_name,'') LIKE '%安全文明%' OR IFNULL(summary,'') LIKE '%安措%' OR IFNULL(summary,'') LIKE '%安全文明%')";
    const paidSql = `SELECT IFNULL(SUM(credit_cents),0) c, COUNT(*) n FROM v3_ncc_seq_line WHERE book=? AND ${hit} AND (subject_code LIKE '1001%' OR subject_code LIKE '1002%' OR subject_code LIKE '1005%' OR subject_code LIKE '1012%')`;
    const usedSql = `SELECT IFNULL(SUM(debit_cents),0) c, COUNT(*) n FROM v3_ncc_seq_line WHERE book=? AND subject_code LIKE '5501%' AND ${hit}`;
    const p = db.prepare(paidSql).get(book);
    const u = db.prepare(usedSql).get(book);
    out.paidCents = Number(p && p.c) || 0; out.paidRows = Number(p && p.n) || 0;
    out.usedCents = Number(u && u.c) || 0; out.usedRows = Number(u && u.n) || 0;
    out.matchedRows = out.paidRows + out.usedRows;
    if (!out.matchedRows) out.note = '序时账里没有摘要或科目名含「安措 / 安全文明」的分录，未匹配到，请手工填写';
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  return out;
}

module.exports = { save, restore, copy, safetyFill, saveInTx, assertBook };
