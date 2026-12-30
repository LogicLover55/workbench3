'use strict';
/**
 * 辅助档案现查 + 回写本地缓存（2026-12-10 Q6）
 *
 * 背景：3.0 的 NCC 报文构建（gateway/builders/ncc.js#specFromDraft）只认本地 ncc_ref，
 * 查不到就阻断「客商档案「X」本地缓存无精确同名（3.0 并行期不实时查 NCC，转人工）」。
 * 本地客商只有 13 条，遇到没见过的客商（如「示例安装工程有限公司」）只能人工去 NCC 建档/查 PK。
 *
 * 2.1 的解法是三级兜底（refService.auxResolve），本模块逐级照搬：
 *   ① 本地 ncc_ref（必须核对档案名与键一致 —— 历史「近似即采用」可能把 A 的报文存在 B 的键下）
 *   ② skill 已用过的档案（ncc_api/subjects.json 的 aux 段，松岭口径）
 *   ③ 现查 NCC（子进程 tools/ncc_ref_lookup.js / ncc_project_lookup.js，命中即写回 ncc_ref）
 *
 * 与 2.1 的差异（3.0 侧适配，不改判定口径）：
 *   - 2.1 用 spawnSync（同步阻塞）；3.0 是单进程 HTTP 服务，用异步 execFile，避免卡死事件循环。
 *   - 2.1 的「会话过期自动重借」由 refService 自己做；3.0 直接复用 ncc_ref_lookup 的错误码
 *     （NCC_SESSION / NCC_NO_EXACT / NCC_NO_RESULT / NCC_UNSUPPORTED），会话过期时提示用户点
 *     「刷新 NCC 会话」，不在本模块里偷偷刷（一次 CDP 借会话 3–10 秒，写路径上等不起）。
 *   - 只认**精确同名**（NFKC + 去空白后比较）。近似候选原样带回给人工认领，绝不自动挑一条
 *     —— 挂错主体会让余额归错单位，账面上看不出来（2.1 2026-11-16 用户第 2 条）。
 *
 * 班组（team）是 NCC 自定义档案（defdoc），参照接口未打通：查不到 ≠ 不存在，
 * 明确报 NCC_UNSUPPORTED，不当成缺档。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { withWriteTx, logOperation, now, err, cfg } = require('./_core');
const dbm = require('../repo/db');
const { defaultBook } = require('../domain/rules/bookScope');

const APP = path.resolve(__dirname, '..', '..');
const REF_TOOL = path.join(APP, 'tools', 'ncc_ref_lookup.js');
const PROJ_TOOL = path.join(APP, 'tools', 'ncc_project_lookup.js');

const VERSION = 'aux-lookup-v1';
const REF_TYPE = { person: 'staff', counterparty: 'customer', team: 'team', project: 'project' };
const TYPECODE = { person: '0002', counterparty: '0004', team: 'bz', project: '0010' };
const KIND_LABEL = { person: '人员', counterparty: '客商', team: '班组', project: '项目' };

/** 名称归一化：只用于判定同名，不改写档案本身（与 2.1 normName 逐字一致） */
function normName(s) { return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, ''); }

/** ncc_api 目录：与 ops/ncc-session.js / fetchers/v1/ncc_query.js 同一套解析顺序 */
function apiDir() {
  return require('../lib/selfpaths').nccApiDir(process.env.NCC_API_DIR);
}

let _skill = null;
/** ② skill 已用过的档案（ncc_api/subjects.json 的 aux 段） */
function skillAux() {
  if (_skill) return _skill;
  try { _skill = JSON.parse(fs.readFileSync(path.join(apiDir(), 'subjects.json'), 'utf8')).aux || {}; }
  catch (e) { _skill = {}; }
  return _skill;
}

/** 从缓存行里按归一化名称挑一条（坏 json 跳过） */
function pickByName(rows, nm) {
  for (const r of rows) {
    if (!r.payload_json) continue;
    try {
      const p = JSON.parse(r.payload_json);
      if (p && normName(p.m_checkvaluename) === normName(nm)) return p;
    } catch (e) { /* 坏缓存跳过，继续往下 */ }
  }
  return null;
}

/** ① 本地缓存（带档案名核对） */
function localHit(db, kind, name) {
  const refType = REF_TYPE[kind] || 'customer';
  const nm = String(name || '').trim();
  if (!nm) return null;
  const rows = db.prepare('SELECT payload_json FROM ncc_ref WHERE ref_type=? AND (code=? OR name=?)').all(refType, nm, nm);
  const hit = pickByName(rows, nm);
  if (hit) return hit;
  // 2026-12-11：SQL 精确同名只差**全/半角括号、空白**时也算命中——档案名判定口径本来就是
  // NFKC + 去空白（2.1 normName）同口径。实务案例：草稿写「示例建设有限公司」，
  // NCC 档案里是「示例建设有限公司」，精确查不到就一直判「本地缺档」。
  // 数量很小（客商 15 / 人员 7 / 项目 2 / 班组 1），整类扫一遍成本可忽略。
  return pickByName(db.prepare('SELECT payload_json FROM ncc_ref WHERE ref_type=?').all(refType), nm);
}

/** 写回 ncc_ref（等价 2.1 refService.cacheAux） */
function cacheAux(db, kind, name, payload) {
  const refType = REF_TYPE[kind] || 'customer';
  const nm = String(name || '').trim();
  const ts = now();
  const json = JSON.stringify(payload);
  const pk = payload.m_pk_checkvalue;
  const realName = String(payload.m_checkvaluename || nm).trim();

  // 先按档案 PK 找：唯一索引 ux_ref_key = (ref_type, IFNULL(book,''), pk)。
  // 2026-12-11 修：原来只按 code（用户写法）查，遇到全/半角括号不同的同一档案会查不到行
  // → 直接 INSERT → 撞唯一索引 → 500「客商现查失败」（现查其实已成功，挂在回写）。
  let row = pk ? db.prepare("SELECT id FROM ncc_ref WHERE ref_type=? AND IFNULL(book,'')='' AND pk=?").get(refType, pk) : null;
  if (!row) row = db.prepare('SELECT id FROM ncc_ref WHERE ref_type=? AND code=?').get(refType, nm);
  if (!row) {
    const nmNorm = normName(nm);
    for (const r of db.prepare('SELECT id, payload_json FROM ncc_ref WHERE ref_type=?').all(refType)) {
      try {
        if (normName(JSON.parse(r.payload_json || '{}').m_checkvaluename) === nmNorm) { row = { id: r.id }; break; }
      } catch (e) { /* ignore */ }
    }
  }
  if (row) {
    // code/name 一律回填 NCC 真名（不让用户的手写写法污染缓存键）
    db.prepare('UPDATE ncc_ref SET payload_json=?, code=?, name=?, pk=?, updated_at=? WHERE id=?')
      .run(json, realName, realName, pk, ts, row.id);
    return { updated: true, id: row.id };
  }
  const r = db.prepare(`INSERT INTO ncc_ref (ref_type, book, pk, code, name, path, payload_json, updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(refType, null, pk, realName, realName, null, json, ts);
  return { created: true, id: Number(r.lastInsertRowid) };
}

/** 子进程现查（异步；输出单行 JSON） */
function runLookup(script, args, timeout) {
  return new Promise((resolve) => {
    if (!fs.existsSync(script)) return resolve({ ok: false, code: 'NCC_API', err: `找不到 ${script}` });
    execFile(process.execPath, [script, ...args], {
      timeout, encoding: 'utf8', cwd: APP, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    }, (e, stdout, stderr) => {
      const line = String(stdout || '').trim().split('\n').filter(Boolean).pop();
      if (line) {
        try { return resolve(JSON.parse(line)); } catch (e2) { /* 落到下面 */ }
      }
      resolve({ ok: false, code: 'NCC_API', err: (String(stderr || '') || (e && e.message) || '现查进程无输出').slice(0, 200) });
    });
  });
}

/**
 * 解析一个名称（三级兜底，只读；命中现查才写缓存）
 * @param {{write?:boolean}} opt write!==false 才回写 ncc_ref（dry-run 一律不写，3.0「POST 默认干跑」铁律）
 * @returns {{payload:object|null, source:string, error:object|null}}
 */
async function resolveOne(db, kind, name, book, opt = {}) {
  const write = opt.write !== false;
  const nm = String(name || '').trim();
  if (!nm) return { payload: null, source: 'empty', error: null };
  if (!REF_TYPE[kind]) return { payload: null, source: 'bad-kind', error: { code: 'PARAM_INVALID', message: `未知辅助类型：${kind}` } };

  const hit = localHit(db, kind, nm);
  if (hit) return { payload: hit, source: 'cache', error: null };

  const want = TYPECODE[kind];
  const s = skillAux();
  for (const v of Object.values(s)) {
    if (v && v.m_checktypecode === want && normName(v.m_checkvaluename) === normName(nm)) {
      if (write) cacheAux(db, kind, nm, v);
      return { payload: v, source: 'skill', error: null };
    }
  }

  if (kind === 'team') {
    return { payload: null, source: 'unsupported', error: { code: 'NCC_UNSUPPORTED', message: '班组属于 NCC 自定义档案，参照接口暂未打通，无法现查；请到 NCC 档案里核对班组名称' } };
  }

  const target = book || defaultBook(cfg().books);
  if (!target) throw err('PARAM_INVALID', '没有启用的默认账簿');
  const out = kind === 'project'
    ? await runLookup(PROJ_TOOL, [target, nm], 30000)
    : await runLookup(REF_TOOL, [kind, nm, target, ''], 30000);

  if (out && out.ok && out.payload) {
    if (write) cacheAux(db, kind, nm, out.payload);
    return { payload: out.payload, source: 'live', error: null };
  }
  return {
    payload: null, source: 'live',
    error: {
      code: (out && out.code) || 'NCC_API',
      message: (out && out.err) || '现查未返回结果',
      // 只有近似不同名时把候选带上去，让人自己认领，绝不自动挑一条
      candidates: (out && Array.isArray(out.candidates)) ? out.candidates : null,
    },
  };
}

/** 缺档错误码 → 人话 + 下一步 */
function adviceOf(code) {
  switch (String(code || '')) {
    case 'NCC_NO_RESULT': return 'NCC 里确实没有这个档案名，请到 NCC 档案里核对/新增后再试';
    case 'NCC_NO_EXACT': return 'NCC 里有近似档案但没有精确同名，请从候选里挑一个准确名称（不自动挑，挂错主体会让余额归错单位）';
    case 'NCC_SESSION': return 'NCC 会话过期，先在顶栏点「刷新 NCC 会话」再重试';
    case 'NCC_UNSUPPORTED': return '该类型档案不支持现查，只能人工核对';
    default: return '现查失败，稍后重试或人工核对';
  }
}

/** 读/写共用一个即用即关的连接（本模块是人工点击频率，不追求连接池；子进程现查期间不持锁） */
function openDb() { return dbm.open(cfg(), { write: true }); }

/** 批量补档
 * @param {{names:Array<{kind:string,name:string}>, book?:string, apply?:boolean, operator?:string}} opt
 */
async function fill(opt) {
  const list = (opt.names || []).filter(x => x && x.name).map(x => ({ kind: String(x.kind), name: String(x.name).trim() }));
  if (!list.length) throw err('PARAM_INVALID', '没有要补的档案名');
  const book = opt.book || defaultBook(cfg().books);
  if (!book) throw err('PARAM_INVALID', '没有启用的默认账簿');
  const apply = opt.apply === true;

  // 去重（同 kind + 同归一化名称只查一次）
  const seen = new Set();
  const uniq = [];
  for (const x of list) {
    const k = `${x.kind}|${normName(x.name)}`;
    if (seen.has(k)) continue;
    seen.add(k); uniq.push(x);
  }

  const db = openDb();
  const results = [];
  try {
    for (const x of uniq) {
      let r;
      try { r = await resolveOne(db, x.kind, x.name, book, { write: apply }); }
      catch (e) { r = { payload: null, source: 'error', error: { code: 'NCC_API', message: e.message } }; }
      results.push({
        kind: x.kind, label: KIND_LABEL[x.kind] || x.kind, name: x.name,
        ok: !!r.payload, source: r.source,
        pk: r.payload ? r.payload.m_pk_checkvalue : null,
        error: r.error ? { code: r.error.code, message: r.error.message, advice: adviceOf(r.error.code), candidates: r.error.candidates || null } : null,
      });
    }
  } finally { try { db.close(); } catch (e) { /* ignore */ } }

  const okN = results.filter(r => r.ok).length;
  const summary = {
    total: results.length, ok: okN, failed: results.length - okN,
    fromCache: results.filter(r => r.ok && r.source === 'cache').length,
    fromSkill: results.filter(r => r.ok && r.source === 'skill').length,
    fromLive: results.filter(r => r.ok && r.source === 'live').length,
  };

  if (apply && okN) {
    withWriteTx(d => logOperation(d, {
      operationType: 'aux_lookup_fill', objectType: 'ncc_ref', objectId: results.filter(r => r.ok).map(r => r.name).join(',').slice(0, 200),
      before: null, after: { summary, results: results.map(r => ({ kind: r.kind, name: r.name, ok: r.ok, source: r.source, pk: r.pk })) },
      operator: opt.operator || 'web',
    }));
  }

  return {
    ok: summary.failed === 0, version: VERSION, book, summary, results,
    message: summary.failed
      ? `补档 ${summary.total} 条：成功 ${summary.ok}（现查 ${summary.fromLive}）、失败 ${summary.failed}`
      : `补档 ${summary.total} 条全部命中（现查 ${summary.fromLive}、skill ${summary.fromSkill}、缓存 ${summary.fromCache}）`,
  };
}

/** 一张草稿里出现的辅助名称（person/counterparty/team/project） */
function namesOfDraft(db, draftId) {
  const d = db.prepare('SELECT * FROM v3_voucher_draft WHERE id=?').get(Number(draftId));
  if (!d) throw err('NOT_FOUND', `草稿不存在：${draftId}`);
  let lines = [];
  try { lines = JSON.parse(d.lines_json || '[]'); } catch (e) { throw err('PARAM_INVALID', '草稿分录 JSON 损坏'); }
  const out = []; const seen = new Set();
  for (const l of lines) {
    const a = l.aux || {};
    for (const kind of ['person', 'counterparty', 'team', 'project']) {
      const nm = String(a[kind] || '').trim();
      if (!nm) continue;
      const k = `${kind}|${normName(nm)}`;
      if (seen.has(k)) continue;
      seen.add(k); out.push({ kind, name: nm });
    }
  }
  return { draft: d, names: out, book: d.book };
}

/** 只补某张草稿缺的档案 */
async function fillDraft(draftId, opt = {}) {
  const db = openDb();
  let names; let book; let draft;
  try {
    const r = namesOfDraft(db, draftId);
    draft = r.draft; book = r.book;
    names = r.names.filter(x => !localHit(db, x.kind, x.name));
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  if (!names.length) {
    return { ok: true, version: VERSION, draftId: Number(draftId), draftNo: draft.draft_no, book, summary: { total: 0, ok: 0, failed: 0 }, results: [], message: '这张草稿的辅助档案本地都齐了，不需要补' };
  }
  const r = await fill({ names, book, apply: opt.apply === true, operator: opt.operator });
  return { ...r, draftId: Number(draftId), draftNo: draft.draft_no };
}

/**
 * 全量扫描：所有待写草稿（draft/exported）里本地缺的辅助档案
 * @param {{book?:string, apply?:boolean, operator?:string, limit?:number}} opt
 */
async function scanMissing(opt = {}) {
  const db = openDb();
  const rows = db.prepare(`SELECT id, draft_no, book, lines_json FROM v3_voucher_draft WHERE status IN ('draft','exported')${opt.book ? ' AND book=?' : ''} ORDER BY id`)
    .all(...(opt.book ? [opt.book] : []));
  const miss = new Map();
  try {
    for (const r of rows) {
      let lines = [];
      try { lines = JSON.parse(r.lines_json || '[]'); } catch (e) { continue; }
      for (const l of lines) {
        const a = l.aux || {};
        for (const kind of ['person', 'counterparty', 'team', 'project']) {
          const nm = String(a[kind] || '').trim();
          if (!nm) continue;
          const k = `${kind}|${normName(nm)}`;
          if (miss.has(k)) { miss.get(k).drafts.push(r.draft_no); continue; }
          if (localHit(db, kind, nm)) continue;
          miss.set(k, { kind, name: nm, book: r.book, drafts: [r.draft_no] });
        }
      }
    }
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  const names = [...miss.values()];
  const limit = Number(opt.limit) > 0 ? Number(opt.limit) : 60;
  const take = names.slice(0, limit);
  if (!take.length) {
    return { ok: true, version: VERSION, scanned: rows.length, summary: { total: 0, ok: 0, failed: 0 }, results: [], missing: [], message: `扫描 ${rows.length} 张待写草稿，辅助档案本地都齐了` };
  }
  const r = await fill({ names: take.map(x => ({ kind: x.kind, name: x.name })), book: opt.book || take[0].book, apply: opt.apply === true, operator: opt.operator });
  return {
    ...r, scanned: rows.length,
    missing: names.map(x => ({ kind: x.kind, name: x.name, drafts: x.drafts.slice(0, 5), draftsCount: x.drafts.length })),
    message: r.message + (names.length > take.length ? `（还有 ${names.length - take.length} 条本次未处理，再点一次继续）` : ''),
  };
}

module.exports = { fill, fillDraft, scanMissing, resolveOne, localHit, cacheAux, adviceOf, namesOfDraft, VERSION, _internal: { normName, apiDir, skillAux } };
