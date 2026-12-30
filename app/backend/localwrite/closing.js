'use strict';
/**
 * closing.setState \u672c\u5730\u5199\u5165\uff08P6a \u00b7 closing.setState \u4e13\u9879\uff0c2026-12-02 \u7528\u6237\u88c1\u51b3\u8865\u9f50\uff09
 *
 * \u5bf9\u7167 2.1 \u771f\u5b9e\u5b9e\u73b0\uff08legacy/v2_workbench2/backend/read-models/closingQuery.js#setState\uff09\uff1a
 *   - \u552f\u4e00\u952e\uff1aclosing_check_state (book, period, item_key)\uff1b\u5b58\u5728\u5219 UPDATE\uff0c\u5426\u5219 INSERT\u3002
 *   - 2.1 \u539f\u7248\u6ca1\u6709\u9884\u89c8\u3001\u6ca1\u6709\u5ba1\u8ba1\u2014\u2014\u7528\u6237\u5df2\u88c1\u51b3\uff1a3.0 \u8fd9\u6b21\u8981\u5728\u540c\u4e00\u5f20\u8868\u4e0a\u8865\u9f50
 *     apply:false \u9884\u89c8\uff08\u53ea\u8bfb before/after\uff0c\u4e0d\u52a8\u5e93\uff09+ apply:true \u624d\u771f\u6b63\u5199\u5e93 + \u5199\u4e00\u6761
 *     operation_log \u5ba1\u8ba1\uff08\u5b57\u6bb5\u5bf9\u7167 legacy/backend/repositories/auditRepo.js#logOperation\uff09\u3002
 *
 * \u9884\u89c8/\u5ba1\u8ba1\u7684\u58f3\u5b50\u53c2\u7167\u540c\u4e00\u4ee3\u7801\u5e93\u91cc\u5df2\u6709\u7684\u300capply \u95e8\u95e8\u300d\u5148\u4f8b
 * \uff08legacy/backend/controllers/workbench.js#resolveException\uff1a
 *   preview \u5bf9\u8c61\u91cc\u5e26 apply/before/after\uff0capply!==true \u76f4\u63a5\u8fd4\u56de preview \u4e0d\u5199\u5e93\uff1b
 *   operator \u53d6 body.operator\uff0c\u7f3a\u7701 'web'\uff09\uff0c\u672c\u6587\u4ef6\u7167\u6b64\u53e3\u5f84\u5b9e\u73b0\uff0c\u672a\u518d\u65b0\u9020\u4e00\u5957\u5ba1\u8ba1\u8868\u7ed3\u6784\u6216\u5b57\u6bb5\u7ea6\u5b9a\u3002
 *
 * \u53ef\u5199\u8fde\u63a5\uff1a\u590d\u7528 backend/server.js 2026-12-02 \u65b0\u589e\u7f51\u5173\u53ef\u5199\u8fde\u63a5\u540c\u6837\u7684\u5f00\u6cd5\u2014\u2014
 * repo/db.js#open(cfg, {write:true})\uff0c\u4e0d\u81ea\u5df1\u53d1\u660e\u65b0\u7684\u5f00\u8fde\u63a5\u65b9\u5f0f\u3002
 */
const dbm = require('../repo/db');

function err(code, message) { return Object.assign(new Error(message), { code }); }

function booksInScope(cfg) { return (cfg.books.books || []).filter(b => b.inScope).map(b => b.key); }

function bookLabel(cfg, key) {
  const b = (cfg.books.books || []).find(x => x.key === key);
  return (b && b.label) || key;
}

function assertInScope(cfg, book) {
  const scope = booksInScope(cfg);
  if (scope.includes(book)) return book;
  throw err('PARAM_INVALID',
    `\u8d26\u7c3f\u300c${bookLabel(cfg, book)}\u300d\u4e0d\u5728\u672c\u6b21\u8303\u56f4\u5185\uff08\u5f53\u524d\u7eb3\u5165\uff1a${scope.map(k => bookLabel(cfg, k)).join('\u3001')}\uff09`);
}

function defBook(cfg) {
  const s = booksInScope(cfg);
  return s.includes('proj_a') ? 'proj_a' : s[0];
}

const pad = n => String(n).padStart(2, '0');
/** \u65f6\u95f4\u6233\u683c\u5f0f\u5bf9\u9f50 2.1 normalizers/date.js#now()\uff1aYYYY-MM-DD HH:MM:SS\uff0c\u672c\u5730\u65f6\u533a */
function nowTs() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// \u60f0\u6027\u5355\u4f8b\uff1a\u540c\u4e00\u8fdb\u7a0b\u5185\u53ea\u5f00\u4e00\u6761\u53ef\u5199\u8fde\u63a5\uff0c\u907f\u514d\u6bcf\u6b21\u8bf7\u6c42\u90fd\u91cd\u65b0\u6253\u5f00 SQLite \u6587\u4ef6\u3002
let _writeDb = null;
function getWriteDb(cfg) {
  if (!_writeDb) _writeDb = dbm.open(cfg, { write: true });
  return _writeDb;
}

/**
 * POST /api/closing/state \u7684\u672c\u5730\u5199\u5165\u5b9e\u73b0\u3002
 * @param {{body: object, cfg: object, db?: object}} ctx
 *   db\uff1a\u4f9b\u6d4b\u8bd5\u6ce8\u5165\u53ef\u5199\u8fde\u63a5\uff1b\u7701\u7565\u5219\u8d70 getWriteDb(cfg) \u7684\u60f0\u6027\u5355\u4f8b\u3002
 */
function setState({ body, cfg, db }) {
  const b = body || {};
  const book = b.book || defBook(cfg);
  assertInScope(cfg, book);

  const period = b.period;
  const itemKey = b.itemKey || b.item_key;
  if (!period || !itemKey) throw err('PARAM_INVALID', '\u7f3a book / period / itemKey');
  if (!/^\d{4}-\d{2}$/.test(String(period))) throw err('PARAM_INVALID', '\u671f\u95f4\u683c\u5f0f\u5e94\u4e3a YYYY-MM\uff08\u4f8b\u5982 2026-11\uff09');

  const done = b.done === true || b.done === 1 || b.done === '1' || b.done === 'true';
  const note = b.note != null ? String(b.note) : null;
  const operator = b.operator || 'web';
  const apply = b.apply === true;

  const wdb = db || getWriteDb(cfg);
  const existing = wdb.prepare(
    'SELECT id, done, note, updated_at FROM closing_check_state WHERE book=? AND period=? AND item_key=?'
  ).get(book, period, itemKey);
  const before = existing
    ? { done: !!existing.done, note: existing.note, updatedAt: existing.updated_at }
    : { done: false, note: null, updatedAt: null };

  const preview = {
    apply, book, period, itemKey,
    before,
    after: { done, note },
    changed: before.done !== done || (before.note || null) !== (note || null),
  };
  if (!apply) return preview;

  const ts = nowTs();
  wdb.exec('BEGIN IMMEDIATE');
  try {
    if (existing) {
      wdb.prepare('UPDATE closing_check_state SET done=?, note=?, updated_at=? WHERE id=?')
        .run(done ? 1 : 0, note, ts, existing.id);
    } else {
      wdb.prepare(`INSERT INTO closing_check_state (book, period, item_key, done, note, updated_at)
        VALUES (?,?,?,?,?,?)`).run(book, period, itemKey, done ? 1 : 0, note, ts);
    }
    wdb.prepare(`INSERT INTO operation_log
      (operation_type, object_type, object_id, before_json, after_json, operator, operated_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      'closing.setState', 'closing_check_state', `${book}|${period}|${itemKey}`,
      JSON.stringify(before), JSON.stringify({ done, note, updatedAt: ts }),
      operator, ts,
    );
    wdb.exec('COMMIT');
  } catch (e) {
    try { wdb.exec('ROLLBACK'); } catch (_e2) { /* ignore */ }
    throw e;
  }

  preview.after.updatedAt = ts;
  return preview;
}

module.exports = { setState, _resetWriteDbForTest: () => { _writeDb = null; } };
