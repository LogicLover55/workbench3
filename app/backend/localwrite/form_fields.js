'use strict';
/**
 * 表单字段落表（2026-12-09 新增）：OA 表单快照 oa_form.json → oa_document_field
 *
 * 背景：3.0 的同步流程历史上**不写字段表**（见 syncDaily.js 原注释「2.1 判缺读的是
 * oa_document_field，3.0 的同步不写字段表」）。同步里已有的三类定向补抓
 * （ensureScopeForms / ensureTransferUnits / ensureTransferContent）只把结果写进
 * oa_form.json 快照，从不落表，于是下游全读不到：
 *   - 凭证草稿 voucherDraftService 读 transfer_content / loan_purpose / subsidy_total 等
 *   - 列表对方单位 counterpartyOf 读 party_b / builder / supplier
 *   - 备用金候选 reserveCandidates 读 reason / travel_reason / usage_detail
 * 本模块补这一环：快照已有 → 直接灌表；快照没有 → 按上限补抓再灌表。
 *
 * 与 2.1 版 import_form_fields.js 的**刻意差异**（2.1 版不可直接用于 3.0）：
 *   1. 不做 `DELETE FROM oa_document_field` 全量重灌 —— 3.0 表里有 4586 行 source='oa_detail'，
 *      同一 field_key 有多行（档案 PK /「(显示值)」/ 标签文案）。清表会冲掉 party_b 的
 *      「(显示值)」行，正是 2026-12-08 修对方单位为空的依赖。本模块只 INSERT。
 *   2. 已有任意字段的单整单跳过，避免与 oa_detail 打架（幂等，可反复跑）。
 *   3. field_key 按 config/oa-field-map.json#map 映射；未登记标签留 NULL，
 *      凭证草稿的 null 键正则兜底依赖这些行，不能丢。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');

const VERSION = 'form-fields-v1';
// 每单 iframe 渲染约 9s（并发 3 的实测吞吐），30 单 ≈ 4.5 分钟，给 420s 超时留余量。
// 日常新增约 4 单/天，只有 OA 会话连续断几天才会积压到这个量。
const DEFAULT_FETCH_LIMIT = 30;
const FETCH_TIMEOUT_MS = 420000;
const FETCH_CONCURRENCY = 3;

const snapFile = () => path.join(cfg().root, 'data', 'oa', 'oa_form.json');
const fetchTool = () => path.join(cfg().root, 'backend', 'fetchers', 'oa', 'form.js');

function readSnapshot(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { forms: j.forms || {}, fetchedAt: j.fetchedAt || null };
}
function labelMap() {
  try { return JSON.parse(fs.readFileSync(path.join(cfg().root, 'config', 'oa-field-map.json'), 'utf8')).map || {}; }
  catch (e) { return {}; }
}

/** 零字段单据（fd_id 非空、在范围内），补抓与落表的候选源 */
function zeroFieldDocs(db, limit = 0) {
  const sql = `SELECT d.id, d.fd_id, d.doc_no, d.process_type
    FROM oa_document d
    WHERE d.business_scope = 'in_scope' AND IFNULL(d.fd_id,'') <> ''
      AND NOT EXISTS (SELECT 1 FROM oa_document_field f WHERE f.oa_id = d.id)
    ORDER BY d.id DESC` + (limit > 0 ? ' LIMIT ' + Number(limit) : '');
  return db.prepare(sql).all();
}

/** 组装待写入行（纯函数，不做 IO 判定） */
function planRows(forms, docs, existing, map) {
  const byFd = new Map();
  for (const d of docs) if (d.fd_id) byFd.set(String(d.fd_id), d);
  const rows = [];
  const noKey = {};
  const docIds = new Set();
  for (const [fdId, f] of Object.entries(forms || {})) {
    const doc = byFd.get(String(fdId));
    if (!doc) continue;
    const have = existing[doc.id];
    if (have && have.size) continue;              // 已有字段 → 整单跳过（幂等）
    for (const [label, val] of Object.entries(f.fields || {})) {
      const v = val == null ? '' : String(val).trim();
      if (!v) continue;
      if (have && have.has(label)) continue;
      const key = map[label] || null;
      if (!key) noKey[label] = (noKey[label] || 0) + 1;
      rows.push([doc.id, label, v, key]);
      docIds.add(doc.id);
    }
  }
  return { rows, docIds, noKey };
}

/** 落表（单事务，按单记一条审计，不逐行刷 log） */
function applyRows(db, rows, { fetchedAt, operator = 'sync', snapshot = 'oa_form.json' }) {
  if (!rows.length) return { written: 0, docs: 0 };
  const ts = now();
  const ins = db.prepare(`INSERT INTO oa_document_field
    (oa_id, field_name, field_value, fetched_at, field_key, is_manual, source)
    VALUES (?,?,?,?,?,0,'oa_form')`);
  const perDoc = {};
  for (const [oaId, name, value, key] of rows) {
    ins.run(oaId, name, value, fetchedAt || ts, key);
    perDoc[oaId] = (perDoc[oaId] || 0) + 1;
  }
  for (const [oaId, cnt] of Object.entries(perDoc)) {
    logOperation(db, {
      operationType: 'import_form_fields', objectType: 'oa_document', objectId: oaId,
      after: { source: 'oa_form', fields: cnt, snapshot, fetchedAt }, operator,
    });
  }
  return { written: rows.length, docs: Object.keys(perDoc).length };
}

/**
 * 2026-12-22：OA 表单子表 → v3_oa_document_subtable（T0 一票多行逐行配对，F-374 四次修订 / 方案 B）。
 * 快照 forms[fdId].tables 形如 { 表名: [ {表头: 值, ...}, ... ] }；按「单据 + 表名 + 行号(1 起)」存整行 JSON。
 * 纯函数：只组装待写行，不做 IO。非数组/空行/非对象行跳过。
 */
function planSubtableRows(forms, docs) {
  const byFd = new Map();
  for (const d of docs || []) if (d.fd_id) byFd.set(String(d.fd_id), d);
  const rows = [];
  for (const [fdId, f] of Object.entries(forms || {})) {
    const doc = byFd.get(String(fdId));
    if (!doc || !f || !f.tables || typeof f.tables !== 'object') continue;
    for (const [tableName, list] of Object.entries(f.tables)) {
      if (!Array.isArray(list) || !list.length) continue;
      let n = 0;
      for (const rec of list) {
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
        n++;
        rows.push([doc.id, String(fdId), String(tableName), n, JSON.stringify(rec)]);
      }
    }
  }
  return { rows };
}

/** 落库（调用方负责事务）：快照里出现的每个「单据+表」先清后插，保证与快照一致且幂等 */
function applySubtableRows(db, rows, { fetchedAt, operator = 'sync', snapshot = 'oa_form.json' } = {}) {
  if (!rows || !rows.length) return { written: 0, docs: 0, tables: 0 };
  const ts = now();
  const pairs = new Map();
  for (const r of rows) {
    const k = r[0] + '|' + r[2];               // oa_id|table_name
    pairs.set(k, { oaId: r[0], tableName: r[2] });
  }
  const del = db.prepare('DELETE FROM v3_oa_document_subtable WHERE oa_id=? AND table_name=?');
  for (const p of pairs.values()) del.run(p.oaId, p.tableName);
  const ins = db.prepare(`INSERT INTO v3_oa_document_subtable
    (oa_id, fd_id, table_name, row_no, row_json, fetched_at, source, updated_at)
    VALUES (?,?,?,?,?,?,'oa_form',?)`);
  const perDoc = {}; const tables = new Set();
  for (const [oaId, fdId, tableName, rowNo, rowJson] of rows) {
    ins.run(oaId, fdId, tableName, rowNo, rowJson, fetchedAt || ts, ts);
    perDoc[oaId] = (perDoc[oaId] || 0) + 1;
    tables.add(oaId + '|' + tableName);
  }
  for (const [oaId, cnt] of Object.entries(perDoc)) {
    logOperation(db, {
      operationType: 'import_form_subtable', objectType: 'oa_document', objectId: oaId,
      after: { source: 'oa_form', rows: cnt, snapshot, fetchedAt }, operator,
    });
  }
  return { written: rows.length, docs: Object.keys(perDoc).length, tables: tables.size };
}

/**
 * 2026-12-29：转账通知单「填制单位 / 往来单位 / 签发单位」补落表。
 *   背景：oa_units.json 缓存里已有 134 条单位的 fill/peer/issue，但 v3_oa_document_field 只落了其中一部分
 *   （form_fields 的 planRows 对「已有任意字段的单」整单跳过，老单的 oa_detail 字段先落库 → 单位字段永远补不进去），
 *   列表「对方单位」列（contact_unit）因此大面积为空。这里按缓存幂等补插缺失的单位字段行（source='oa_units'）。
 *   只补已有字段的单里缺的键；零字段单仍走 planRows 从快照整单导入，不会冲突。
 */
function backfillTransferUnits(db, opt = {}) {
  if (opt.off) return { written: 0, docs: 0, skipped: true };
  const file = opt.unitsFile || path.join(cfg().root, 'data', 'oa', 'oa_units.json');
  if (!fs.existsSync(file)) return { written: 0, docs: 0 };
  let units = {};
  try { units = (JSON.parse(fs.readFileSync(file, 'utf8')).units) || {}; } catch (e) { return { written: 0, docs: 0, error: String(e.message || e).slice(0, 200) }; }
  const map = labelMap();
  const docs = db.prepare("SELECT id, fd_id, doc_no FROM oa_document WHERE process_type='transfer' AND IFNULL(fd_id,'')<>''").all();
  const have = new Map();
  for (const r of db.prepare("SELECT f.oa_id, f.field_key, f.field_name FROM oa_document_field f JOIN oa_document d ON d.id=f.oa_id WHERE d.process_type='transfer'").all()) {
    let s = have.get(r.oa_id); if (!s) { s = new Set(); have.set(r.oa_id, s); }
    if (r.field_key) s.add('k:' + r.field_key);
    if (r.field_name) s.add('n:' + r.field_name);
  }
  const pairs = [['填制单位', 'prepare_unit', 'fill'], ['往来单位', 'contact_unit', 'peer'], ['签发单位', 'issue_unit', 'issue']];
  const ts = now();
  const ins = db.prepare(`INSERT INTO oa_document_field (oa_id, field_name, field_value, fetched_at, field_key, is_manual, source)
    VALUES (?,?,?,?,?,0,'oa_units')`);
  let written = 0; const touched = new Set();
  for (const d of docs) {
    const u = units[String(d.fd_id)];
    if (!u) continue;
    const s = have.get(d.id);
    if (!s || !s.size) continue;          // 零字段单交给 planRows 整单导入，避免此处先插导致整单被跳过
    for (const [label, key, prop] of pairs) {
      const v = String(u[prop] || '').trim();
      if (!v || s.has('k:' + key) || s.has('n:' + label)) continue;
      ins.run(d.id, label, v, ts, map[label] || key);
      s.add('k:' + key); s.add('n:' + label); written++; touched.add(d.id);
    }
  }
  return { written, docs: touched.size };
}

/**
 * 主入口：快照已有的直接灌表；缺的补抓再灌。
 * opt.limit       本轮最多补抓多少单（默认 40，与 ensureScopeForms 同量级）
 * opt.off         显式跳过本步骤
 * 失败一律不阻断同步（与 ensure* 同口径），错误如实返回。
 */
function syncFromOa(opt = {}) {
  const t0 = Date.now();
  if (opt.off || String(process.env.WB3_FORM_FIELDS || '').toLowerCase() === 'off') {
    return { skipped: true, note: 'WB3_FORM_FIELDS=off', ms: Date.now() - t0, version: VERSION };
  }
  const c = cfg();
  const limit = Math.max(0, Math.min(200, opt.limit == null ? DEFAULT_FETCH_LIMIT : Number(opt.limit)));
  const map = labelMap();
  const file = snapFile();

  // 1. 只读选候选
  let cands = [];
  let docsR = [];
  let snap = { forms: {}, fetchedAt: null };
  const dbR = dbm.open(c);
  try {
    cands = zeroFieldDocs(dbR, 0);
    docsR = dbR.prepare('SELECT id, fd_id FROM oa_document').all();
    if (fs.existsSync(file)) snap = readSnapshot(file);
  } finally { try { dbR.close(); } catch (e) { /* ignore */ } }

  // 1.5 子表落库（2026-12-22）：不依赖「零字段单据」候选，每次同步都把快照里的 tables 同步进库（幂等、按 单据+表 替换）
  let subtables = { written: 0, docs: 0, tables: 0 };
  try {
    const subPlan = planSubtableRows(snap.forms, docsR);
    if (subPlan.rows.length) subtables = withWriteTx(db => applySubtableRows(db, subPlan.rows, { fetchedAt: snap.fetchedAt, operator: 'sync' }));
  } catch (e) { subtables = { error: String(e.message || e).slice(0, 300) }; }

  // 1.6 2026-12-29：转账通知单单位字段补落表（oa_units.json → 缺 contact_unit/prepare_unit/issue_unit 的老单）
  let unitsBackfill = { written: 0, docs: 0 };
  try { unitsBackfill = withWriteTx(db => backfillTransferUnits(db, {})); }
  catch (e) { unitsBackfill = { error: String(e.message || e).slice(0, 300) }; }

  if (!cands.length) {
    return { candidates: 0, importedRows: 0, importedDocs: 0, fetched: 0, ms: Date.now() - t0, version: VERSION, note: '无零字段单据', subtables, unitsBackfill };
  }

  // 2. 缺快照的补抓（上限 limit，一次子进程）
  const need = cands.filter(d => {
    const f = snap.forms[String(d.fd_id)];
    return !(f && f.fields && Object.keys(f.fields).length);
  });
  let fetched = 0, fetchOk = true, fetchError = null;
  if (need.length && limit > 0) {
    const pick = need.slice(0, limit);
    const tool = fetchTool();
    if (!fs.existsSync(tool)) {
      fetchOk = false; fetchError = '抓取脚本缺失：' + tool;
    } else {
      const r = spawnSync(process.execPath, [tool, `--fd=${pick.map(x => x.fd_id).join(',')}`, `--concurrency=${FETCH_CONCURRENCY}`], {
        cwd: c.root, encoding: 'utf8', timeout: FETCH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
      });
      fetched = pick.length;
      fetchOk = r.status === 0;
      if (!fetchOk) fetchError = ((r.stderr || '') + (r.stdout || '')).slice(-300) || ('退出码 ' + r.status);
      try { snap = readSnapshot(file); } catch (e) { /* 抓取失败时沿用旧快照 */ }
    }
  }

  // 3. 落表（独立事务；已有字段的单在 planRows 里再次整单跳过）
  const dbW = dbm.open(c);
  let existing = {};
  let docs = [];
  try {
    docs = dbW.prepare('SELECT id, fd_id, doc_no FROM oa_document').all();
    for (const r of dbW.prepare('SELECT oa_id, field_name FROM oa_document_field').all()) {
      (existing[r.oa_id] = existing[r.oa_id] || new Set()).add(r.field_name);
    }
  } finally { try { dbW.close(); } catch (e) { /* ignore */ } }

  const { rows, noKey } = planRows(snap.forms, docs, existing, map);
  const applied = rows.length ? withWriteTx(db => applyRows(db, rows, { fetchedAt: snap.fetchedAt, operator: 'sync' })) : { written: 0, docs: 0 };
  const noKeyTop = Object.entries(noKey).sort((a, b) => b[1] - a[1]).slice(0, 6).map(x => x[0] + '×' + x[1]);

  return {
    candidates: cands.length, needFetch: need.length, fetched, fetchOk, fetchError,
    importedRows: applied.written, importedDocs: applied.docs,
    unmappedLabels: noKeyTop, subtables, unitsBackfill,
    ms: Date.now() - t0, version: VERSION,
  };
}

/**
 * 2026-12-22：T0 一票多明细行票据的 OA 表单补抓（每日同步调用）。
 *   新表单（CLSQD 等）需要补助明细表做逐行配对；老快照没抓子表 / 新单未抓过快照时，强制重抓一次。
 *   范围：票种 T0（规则 formal.invoiceTypes）、同票号易税明细行 >= 2、关联唯一 OA 单据、fd_id 非空、
 *         票号前缀不在老表单兜底白名单（legacyFallback.invoicePrefixes，如 CLFYBX(YS) 不再使用）、
 *         该单据在 v3_oa_document_subtable 里还没有 formal.multiLine.subTable 子表。
 *   防抖：快照顶层 subtableAttempts[fdId] 记录上次重抓时间（默认 7 天内不重复）；抓完即把涉及单据的子表落库。
 */
function ensureT0MultiLineForms(opt = {}) {
  const t0 = Date.now();
  if (opt.off || process.env.NODE_TEST_CONTEXT) return { skipped: true, note: '测试进程不做外部抓取（NODE_TEST_CONTEXT）', ms: Date.now() - t0, version: VERSION };
  const c = cfg();
  const R = c.rules || {};
  const ML = R.invoiceMatch && R.invoiceMatch.formal && R.invoiceMatch.formal.multiLine;
  if (!ML || ML.enabled !== true) return { skipped: true, note: 'multiLine disabled', ms: 0 };
  const LF = ML.legacyFallback && ML.legacyFallback.enabled ? ML.legacyFallback : null;
  const prefixes = LF && Array.isArray(LF.invoicePrefixes) ? LF.invoicePrefixes : [];
  const limit = Math.max(0, Math.min(50, opt.limit == null ? 10 : Number(opt.limit)));
  const retryDays = Number(opt.retryDays == null ? 7 : opt.retryDays);
  const file = snapFile();
  if (!fs.existsSync(file)) return { skipped: true, note: '无快照文件', ms: Date.now() - t0, version: VERSION };

  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { error: '快照读取失败：' + String(e.message || e).slice(0, 200), ms: Date.now() - t0, version: VERSION }; }
  const attempts = raw.subtableAttempts || {};
  const dbR = dbm.open(c);
  let cands = [];
  try {
    let hasSub = new Set();
    try {
      hasSub = new Set(dbR.prepare('SELECT DISTINCT oa_id FROM v3_oa_document_subtable WHERE table_name=?').all(ML.subTable).map(r => r.oa_id));
    } catch (e) { /* 未迁移 0023：按无子表处理 */ }
    const rows = dbR.prepare(`SELECT i.id AS invoice_id, i.invoice_no, d.id AS oa_id, d.fd_id, d.doc_no,
        (SELECT COUNT(*) FROM v3_yishui_invoice_line l WHERE l.inv_no = i.invoice_no) AS line_cnt,
        (SELECT COUNT(*) FROM v3_oa_invoice_relation r2 WHERE r2.invoice_id = i.id) AS oa_cnt
      FROM v3_invoice i
      JOIN v3_oa_invoice_relation r ON r.invoice_id = i.id
      JOIN oa_document d ON d.id = r.oa_id
      WHERE i.invoice_type = 'T0' AND IFNULL(d.fd_id,'') <> ''`).all();
    const seenFd = new Set();
    for (const r of rows) {
      if (Number(r.line_cnt) < 2 || Number(r.oa_cnt) !== 1) continue;
      if (prefixes.some(p => String(r.invoice_no || '').startsWith(p))) continue;   // 老表单：走合计兜底，不重抓
      if (hasSub.has(r.oa_id)) continue;
      const fd = String(r.fd_id);
      if (seenFd.has(fd)) continue;
      seenFd.add(fd);
      const at = attempts[fd];
      if (at && retryDays > 0) {
        const ts = Date.parse(String(at).replace(' ', 'T'));
        if (Number.isFinite(ts) && (Date.now() - ts) < retryDays * 86400000) continue;
      }
      cands.push({ fdId: fd, oaId: r.oa_id, docNo: r.doc_no || '', invoiceNo: r.invoice_no || '' });
    }
  } finally { try { dbR.close(); } catch (e) { /* ignore */ } }

  if (!cands.length) return { candidates: 0, fetched: 0, subtableRows: 0, ms: Date.now() - t0, version: VERSION };
  const pick = cands.slice(0, limit);
  const tool = fetchTool();
  if (!fs.existsSync(tool)) return { candidates: cands.length, fetched: 0, fetchOk: false, fetchError: '抓取脚本缺失：' + tool, ms: Date.now() - t0, version: VERSION };

  const r = spawnSync(process.execPath, [tool, `--fd=${pick.map(x => x.fdId).join(',')}`, `--concurrency=${FETCH_CONCURRENCY}`], {
    cwd: c.root, encoding: 'utf8', timeout: FETCH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
  });
  const fetchOk = r.status === 0;
  const fetchError = fetchOk ? null : (((r.stderr || '') + (r.stdout || '')).slice(-300) || ('退出码 ' + r.status));

  // 记录本次尝试（防抖），并把涉及单据的子表从新快照落库
  let subtableRows = 0;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.subtableAttempts = raw.subtableAttempts || {};
    const ts = now();
    for (const p of pick) raw.subtableAttempts[p.fdId] = ts;
    fs.writeFileSync(file, JSON.stringify(raw, null, 1));
    const plan = planSubtableRows(raw.forms || {}, pick.map(p => ({ id: p.oaId, fd_id: p.fdId })));
    if (plan.rows.length) {
      subtableRows = withWriteTx(db => applySubtableRows(db, plan.rows, { fetchedAt: raw.fetchedAt, operator: 'sync' })).written;
    }
  } catch (e) {
    return { candidates: cands.length, fetched: pick.length, fetchOk, fetchError, subtableError: String(e.message || e).slice(0, 300), ms: Date.now() - t0, version: VERSION };
  }
  return { candidates: cands.length, fetched: pick.length, fetchOk, fetchError, subtableRows, docs: pick.map(x => x.docNo), ms: Date.now() - t0, version: VERSION };
}

module.exports = { syncFromOa, ensureT0MultiLineForms, backfillTransferUnits, _internals: { zeroFieldDocs, planRows, applyRows, planSubtableRows, applySubtableRows, readSnapshot, VERSION } };
