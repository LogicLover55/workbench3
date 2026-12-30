'use strict';
/**
 * 项目档案只读查询（2026-12-20 阶段 3）
 * 只读 v3_project_profile / v3_project_profile_history；派生值与校验用 rules/projectProfile 现算。
 */
const { rt } = require('./_runtime');
const R = require('../../domain/rules/projectProfile');

function get(q = {}) {
  const db = rt().db;
  const book = String(q.book || '').trim();
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  let row = null;
  try { row = db.prepare('SELECT * FROM v3_project_profile WHERE book=?').get(book); } catch (e) {
    return { book, profile: null, derived: null, checks: null, version: 0, historyCount: 0, updatedAt: null, note: '项目档案表尚未建立：请先执行数据库迁移' };
  }
  let historyCount = 0;
  try { historyCount = db.prepare('SELECT COUNT(*) c FROM v3_project_profile_history WHERE book=?').get(book).c; } catch (e) { historyCount = 0; }
  if (!row) return { book, profile: null, derived: null, checks: null, version: 0, historyCount, updatedAt: null, updatedBy: null };
  const profile = R.fromRow(row);
  const c = R.computeProfile(profile);
  return { book, version: Number(row.version) || 1, profile, derived: c.derived, checks: { errors: c.errors, warnings: c.warnings }, historyCount, updatedAt: row.updated_at || null, updatedBy: row.updated_by || null };
}

function history(q = {}) {
  const db = rt().db;
  const book = String(q.book || '').trim();
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  let rows = [];
  try { rows = db.prepare('SELECT version, changed_fields, changed_by, changed_at FROM v3_project_profile_history WHERE book=? ORDER BY version DESC').all(book); } catch (e) { rows = []; }
  const items = rows.map(r => {
    let fields = [];
    try { fields = JSON.parse(r.changed_fields || '[]') || []; } catch (_) { fields = []; }
    return { version: Number(r.version), changedFields: fields, changedCount: fields.length, changedBy: r.changed_by || null, changedAt: r.changed_at || null };
  });
  return { book, items };
}

function historyOne(q = {}, versionRaw) {
  const db = rt().db;
  const book = String(q.book || '').trim();
  const version = Number(versionRaw);
  if (!book) { const e = new Error('缺少账簿（book）'); e.code = 'PARAM_INVALID'; throw e; }
  if (!Number.isInteger(version) || version < 1) { const e = new Error('版本号不对'); e.code = 'PARAM_INVALID'; throw e; }
  let row = null;
  try { row = db.prepare('SELECT * FROM v3_project_profile_history WHERE book=? AND version=?').get(book, version); } catch (e) { row = null; }
  if (!row) { const e = new Error(`找不到 ${book} 的第 ${version} 版档案`); e.code = 'NOT_FOUND'; throw e; }
  let snapshot = null; let fields = [];
  try { snapshot = JSON.parse(row.snapshot_json || 'null'); } catch (_) { snapshot = null; }
  try { fields = JSON.parse(row.changed_fields || '[]') || []; } catch (_) { fields = []; }
  return { book, version, snapshot, changedFields: fields, changedBy: row.changed_by || null, changedAt: row.changed_at || null };
}

module.exports = { get, history, historyOne };
