'use strict';
/**
 * settings.syncBooks —— 本地写入·组3（2026-12-02）
 *   POST /api/settings/books/sync —— books.json → ncc_book 镜像
 *
 * 等价移植对象：legacy/v2_workbench2/backend/services/settingsService.js#syncBooks。
 * 方向固定：config 是源，ncc_book 表是缓存（2.1 原注释）。差异清单 + apply 落库。
 *
 * 审计口径的偏差（已记入报告，属于"范围内、无先例"判断）：
 *   2.1 的 settingsService.syncBooks 本身不调用 auditRepo.logOperation——它完全没有审计这一步
 *   （对照 2.1 controllers/settings.js#syncBooks 和 services/settingsService.js 全文，没有一处
 *   audit.* 调用）。本模块按"落库后写 operation_log"的统一范式补了一条审计（operationType
 *   'sync_books_config'，after_json 放变更摘要），这是主动补强、不是照抄 2.1 行为——如实记录，
 *   供用户核实这条差异是否需要保留。
 */
const { withWriteTx, now, logOperation, err, cfg } = require('./_core');
const dbm = require('../repo/db');

function snapshot(db) {
  return db.prepare('SELECT key, label, pk, project_name, in_scope, fiscal_years, keywords, note FROM ncc_book')
    .all().reduce((m, r) => (m[r.key] = r, m), {});
}

/**
 * body: { apply? }
 * 预演/执行 books.json → ncc_book 同步，字段与 2.1 逐一对齐：
 *   label / pk / project_name / in_scope / fiscal_years(JSON) / keywords(JSON) / note
 */
function syncBooks({ body }) {
  const b = body || {};
  const apply = b.apply === true;
  const c = cfg();
  const books = (c.books && c.books.books) || [];
  if (!books.length) throw err('PARAM_INVALID', '配置 config/books.json 里没有账簿，无法同步');

  const rd = dbm.open(c);
  let cur;
  try { cur = snapshot(rd); } finally { rd.close(); }

  const changes = [];
  for (const bk of books) {
    const want = {
      label: bk.label || bk.key,
      pk: bk.pk || null,
      project_name: bk.project || null,
      in_scope: bk.inScope ? 1 : 0,
      fiscal_years: JSON.stringify(bk.fiscalYears || []),
      keywords: bk.keywords ? JSON.stringify(bk.keywords) : null,
      note: bk.note || null,
    };
    const old = cur[bk.key];
    if (!old) { changes.push({ key: bk.key, action: 'insert', after: want }); continue; }
    const diff = {};
    for (const k of Object.keys(want)) {
      const a = old[k] == null ? null : String(old[k]);
      const cc = want[k] == null ? null : String(want[k]);
      if (a !== cc) diff[k] = { before: old[k], after: want[k] };
    }
    if (Object.keys(diff).length) changes.push({ key: bk.key, action: 'update', diff });
  }
  // 配置里删掉的账簿：只报告，不自动删（可能还有历史数据引用），与 2.1 口径一致
  const orphan = Object.keys(cur).filter(k => !books.some(bk => bk.key === k));
  if (orphan.length) changes.push({ key: orphan.join(','), action: 'orphan_in_db', note: '配置中已不存在，库内保留待人工确认' });

  const preview = { apply, changes, unchanged: books.length - changes.filter(x => x.action !== 'orphan_in_db').length };
  if (!apply || !changes.length) { preview.applied = false; return preview; }

  const ts = now();
  const operator = b.operator || 'web';
  withWriteTx((db) => {
    for (const bk of books) {
      db.prepare(`INSERT INTO ncc_book (key,label,pk,project_name,in_scope,fiscal_years,keywords,note,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(key) DO UPDATE SET
             label=excluded.label, pk=excluded.pk, project_name=excluded.project_name,
             in_scope=excluded.in_scope, fiscal_years=excluded.fiscal_years,
             keywords=excluded.keywords, note=excluded.note, updated_at=excluded.updated_at`)
        .run(bk.key, bk.label || bk.key, bk.pk || null, bk.project || null, bk.inScope ? 1 : 0,
          JSON.stringify(bk.fiscalYears || []), bk.keywords ? JSON.stringify(bk.keywords) : null,
          bk.note || null, ts);
    }
    // 2.1 本身不审计这步（见文件头注释），这里主动补一条，只记变更摘要，不是逐字段镜像
    logOperation(db, {
      operationType: 'sync_books_config', objectType: 'ncc_book', objectId: books.map(x => x.key).join(','),
      before: null,
      after: { changedKeys: changes.filter(x => x.action !== 'orphan_in_db').map(x => x.key), orphanKeys: orphan },
      operator,
    });
  });

  preview.applied = true;
  return preview;
}

/**
 * settings.setSubjectsDisabled —— 本地写入（2026-12-11，用户要求：设置页勾选停用用不到的科目）
 *   POST /api/settings/subjects/disabled
 *   语义：body.codes 是该账簿「要禁用的科目码」全量清单（不是增量），apply:true 才落库。
 *     为什么用全量清单：设置页是树形勾选，用户看到的就是最终结果；增量接口会让「勾/取消勾」
 *     与库内状态漂移（并发两边都改就分不清谁对）。
 *   校验：codes 必须都能在本账簿 ncc_ref(ref_type='subject') 里找到，否则整单拒绝（防拼错把好科目禁掉）。
 *   边界：只写 v3_subject_disabled，不改 ncc_ref，不影响已有草稿写入 NCC。
 *   body: { book, codes:[], allBooks?:bool, apply?:bool, operator? }
 */
function setSubjectsDisabled({ body }) {
  const b = body || {};
  const book = String(b.book || '').trim();
  if (!book) throw err('PARAM_INVALID', '缺少账簿 book');
  const apply = b.apply === true;
  const codes = [...new Set((Array.isArray(b.codes) ? b.codes : []).map(x => String(x == null ? '' : x).trim()).filter(Boolean))];

  const rd = dbm.open(cfg());
  let known; let allBooks;
  try {
    known = new Set(rd.prepare("SELECT code FROM ncc_ref WHERE ref_type='subject' AND book=?").all(book).map(r => String(r.code)));
    allBooks = rd.prepare("SELECT DISTINCT book FROM ncc_ref WHERE ref_type='subject' AND book IS NOT NULL").all().map(r => String(r.book));
  } finally { rd.close(); }

  const unknown = codes.filter(c => !known.has(c));
  if (unknown.length) throw err('PARAM_INVALID', `这些科目码不在账簿 ${book} 的科目缓存里：${unknown.slice(0, 8).join('、')}${unknown.length > 8 ? ' 等' : ''}`);

  const when = now();
  const operator = b.operator || 'web';
  const targets = b.allBooks === true ? allBooks : [book];
  if (!targets.includes(book)) targets.push(book);

  let before = {};
  const rd2 = dbm.open(cfg());
  try {
    for (const bk of targets) before[bk] = rd2.prepare('SELECT code FROM v3_subject_disabled WHERE book=?').all(bk).map(r => String(r.code)).sort();
  } finally { rd2.close(); }

  const added = {}; const removed = {};
  for (const bk of targets) {
    added[bk] = codes.filter(c => !before[bk].includes(c));
    removed[bk] = before[bk].filter(c => !codes.includes(c));
  }
  const changedN = Object.values(added).reduce((s, a) => s + a.length, 0) + Object.values(removed).reduce((s, a) => s + a.length, 0);

  const preview = {
    apply, book, books: targets,
    beforeCount: targets.reduce((s, bk) => s + before[bk].length, 0),
    afterCount: codes.length * targets.length,
    added, removed, changed: changedN,
    codes,
  };
  if (!apply || !changedN) { preview.applied = false; return preview; }

  const after = {};
  withWriteTx((db) => {
    const del = db.prepare('DELETE FROM v3_subject_disabled WHERE book=?');
    const ins = db.prepare('INSERT INTO v3_subject_disabled (book,code,disabled_at,note) VALUES (?,?,?,?)');
    for (const bk of targets) {
      del.run(bk);
      for (const c of codes) ins.run(bk, c, when, b.note || null);
      after[bk] = codes.slice().sort();
    }
    logOperation(db, {
      operationType: 'set_subject_disabled', objectType: 'v3_subject_disabled', objectId: targets.join(','),
      before, after, operator,
    });
  });

  preview.applied = true;
  preview.after = after;
  return preview;
}

module.exports = { syncBooks, setSubjectsDisabled };
