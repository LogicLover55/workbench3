'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 待判单据池（v2.1.20）
 *
 * 定位：OA 里「项目判不出来」的单据，等在人工这里定归属。
 * 与「异常中心」的区别：异常中心是事后发现的问题，这里是**入账前**的归属确认。
 *
 * 三条口径（2026-11-09 用户定）：
 *   1. 自建流程不显示（按单号前缀 + process_type 双保险，ZJLL 标题带「付款」会被判成付款类）
 *   2. 转账通知单填制单位写「机关」时按**往来单位**判项目（resolveProject 里 fill/peer 都过一遍）
 *   3. 「我发起的」单据按表单**「项目名称」**判
 *
 * 池子不落库：每次按 OA 快照实时算，口径唯一走 normalizers/oa.resolveProject。
 * 库里只存人的决定（oa_pending_decision）：judged＝指定项目并入库，ignored＝与我无关。
 *
 * 三档：
 *   needing  判不出项目 → 必须人判
 *   inferred 能判出具体项目名但不属松岭/竹溪（梅园新岭、南区示例…）→ 人可改写或忽略
 *   ignored  已忽略 / 已判定，可撤销
 */
const fs = require('../support/fs');
const path = require('node:path');
const { all, get, run, tx } = require('../support/db');
const cfgMod = require('../support/config');
const classify = require('../support/rules').processClassify;
const { titleAmount, resolveProject } = require('../support/oaNorm');
const { now } = require('../support/date');
const oaFetcher = require('../support/oaSnapshot');
const oaRepo = require('../repositories/oaRepo');
const invoiceRepo = require('../repositories/invoiceRepo');
const statusService = require('../support/statusService');
const transferHint = require('./transferProjectHint');
const { normalizeOaRows } = require('../support/oaNorm');

const { SNAPSHOT, CONFIG, V1_DATA } = require('../support/paths');
const CONF_FILE = path.join(CONFIG, 'rules', 'pending-judge.json');
const V1 = V1_DATA;

// 池子缓存：OA 快照几 MB，逐次解析太浪费；按快照 mtime 失效
let _cache = null;
const CACHE_MS = 60 * 1000;

function conf() {
  return JSON.parse(fs.readFileSync(CONF_FILE, 'utf8'));
}

/** 默认经办人：唯一来源 config/rules/identity.json#me（不再硬编码姓名） */
function defaultOperator() {
  const me = ((cfgMod.load().rules.identity || {}).me || []).map(x => String(x).trim()).filter(Boolean);
  return me[0] || '';
}

function esc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function readJsonSafe(p, fb) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; }
}

/** 单据所属年份：优先单号里的 YYYYMM（业务日期才真），看不出才用结束时间 */
function docYear(no, endTime) {
  const m = String(no || '').match(/(20\d{2})(0[1-9]|1[0-2])/);
  if (m) return Number(m[1]);
  const d = String(endTime || '').match(/(20\d{2})-/);
  return d ? Number(d[1]) : null;
}

const docPrefix = no => String(no || '').toUpperCase().replace(/[0-9_\-（(].*/, '');

/** 已处置记录（doc_no → {decision, project, process_type, note, decided_at}） */
function decisions() {
  const rows = all('SELECT doc_no, decision, project, process_type, note, decided_by, decided_at FROM oa_pending_decision');
  return new Map(rows.map(r => [r.doc_no, r]));
}

/** 人工判定过的项目（给 normalizeOaRows 当 override 用，同步时不被自动判定推翻） */
function projectOverrides() {
  const rows = all("SELECT doc_no, project FROM oa_pending_decision WHERE decision='judged' AND IFNULL(project,'')<>''");
  return new Map(rows.map(r => [r.doc_no, r.project]));
}

/** 人工选定的模块（同上；用户口径：既要能定项目，也要能定挂在哪个模块下） */
function processTypeOverrides() {
  const rows = all("SELECT doc_no, process_type FROM oa_pending_decision WHERE decision='judged' AND IFNULL(process_type,'')<>''");
  return new Map(rows.map(r => [r.doc_no, r.process_type]));
}

/**
 * 项目判定（2026-11-12 用户第 2 条）
 *
 * 正常口径走 resolveProject（标题 → 表单字段 → 填制/往来单位）；
 * 判不出时再看「待发转账批次明细」里这张单发起时定的项目（fdId 精确对应）。
 * 只做兜底：凡是标题/表单已经能判出的，一律以原有口径为准，不让反查去覆盖。
 */
function projectHit({ title, fields, unit, books, scope, fdId, hints }) {
  const hit = resolveProject({ title, fields, unit, books, scope });
  if (hit.project) return hit;
  const p = (hints && fdId) ? hints.get(String(fdId)) : null;
  if (p && (!scope || scope.has(p))) return { project: p, otherName: null, via: 'transfer_batch' };
  return hit;
}

/**
 * 算池子。结果缓存 60 秒（按 OA 快照 mtime 与 decision 表行数双重失效）。
 * @returns {{needing:Array, inferred:Array, ignored:Array, counts:object, generatedAt:string}}
 */
function pool(opts = {}) {
  const force = !!opts.refresh;
  const myflowPath = path.join(SNAPSHOT, 'oa_myflow.json');
  const mtime = fs.existsSync(myflowPath) ? fs.statSync(myflowPath).mtimeMs : 0;
  const dCount = (get('SELECT COUNT(*) c FROM oa_pending_decision') || {}).c || 0;
  if (!force && _cache && _cache.mtime === mtime && _cache.dCount === dCount && Date.now() - _cache.at < CACHE_MS) {
    return _cache.data;
  }

  const cfg = cfgMod.load();
  const books = cfg.books.books || [];
  const SCOPE = new Set(cfgMod.scopeBooks(cfg.books));
  const C = conf();

  const done = oaFetcher.fetchDone({ mode: 'snapshot' });
  const forms = readJsonSafe(path.join(V1, 'oa_form.json'), { forms: {} }).forms || {};
  const units = readJsonSafe(path.join(V1, 'oa_units.json'), { units: {} }).units || {};
  const known = new Set(all('SELECT doc_no FROM oa_document').map(r => r.doc_no));
  const keepRows = all(`SELECT keep_no, COUNT(DISTINCT inv_no) c, SUM(amount_tax_cents) s
    FROM yishui_invoice_line WHERE IFNULL(keep_no,'') <> '' GROUP BY keep_no`);
  const keep = new Map(keepRows.map(r => [r.keep_no, { c: r.c, s: r.s }]));

  const EX_CO = new RegExp((C.excludeCompanies.keywords || []).map(esc).join('|'));
  const EX_PT = new Set(C.excludeProcessTypes.types || []);
  const EX_PREFIX = (C.excludeDocPrefixes.prefixes || []).map(p => String(p).toUpperCase());
  const OUR_DEPT = new RegExp((C.ourDept.keywords || []).map(esc).join('|'));
  const PT_CN = {};
  for (const c of classify.CATS) PT_CN[c.key] = c.name;

  const dec = decisions();
  // 项目补查口径（2026-11-12 用户第 2 条）：
  //   转账通知单标题不带项目名，只能靠 OA 详情页「填制单位/往来单位」——而那份缓存是 10 月的，
  //   11 月起新发起的单一条都没有，于是全被判「项目不明」堆进待判。
  //   这些单本来就是工作台自己在「待发转账」里发起的，fdId 与批次明细一一对应，直接反查即可。
  const hints = transferHint.projectHintsOf(done.rows.map(r => r.fdId));
  const needing = [];
  const inferred = [];
  const ignored = [];
  const skipped = { inDb: 0, selfFlow: 0, company: 0, notThisYear: 0, outOfPool: 0 };

  for (const r of done.rows) {
    const title = String(r.title || '');
    const isKnown = known.has(r.docNo);
    const d = dec.get(r.docNo);
    const ptAuto = classify.classify(title, r.docNo);
    const f = forms[r.fdId] || {};
    const fields = f.fields || {};
    const u = units[r.fdId] || {};

    // 已处置的单据：优先展示，不再走过滤（否则被忽略的单据在「已忽略」里会凭空消失）
    if (d) {
      const hit0 = projectHit({ title, fields, unit: u, books, scope: SCOPE, fdId: r.fdId, hints });
      ignored.push({
        docNo: r.docNo, fdId: r.fdId, title, applicant: r.person, endTime: r.endTime,
        mydoc: r.mydoc || '', processType: PT_CN[ptAuto] || ptAuto || '',
        amount: f.amount != null ? Math.round(f.amount * 100) : titleAmount(title),
        projectGuess: hit0.otherName || '', inDb: isKnown,
        decision: d.decision, decidedProject: d.project || '', decidedType: d.process_type || '',
        note: d.note || '', decidedAt: d.decided_at,
      });
      continue;
    }

    if (isKnown) { skipped.inDb++; continue; }
    if (C.onlyCurrentYear && docYear(r.docNo, r.endTime) !== 2026) { skipped.notThisYear++; continue; }
    if (!ptAuto) { skipped.outOfPool++; continue; }                                  // 剔除清单（汇总单/招标/对甲产值…）
    if (EX_PT.has(ptAuto)) { skipped.selfFlow++; continue; }
    if (EX_PREFIX.includes(docPrefix(r.docNo))) { skipped.selfFlow++; continue; }
    if (EX_CO.test(title)) { skipped.company++; continue; }

    const hit = projectHit({ title, fields, unit: u, books, scope: SCOPE, fdId: r.fdId, hints });
    if (hit.project) { skipped.inDb++; continue; }        // 已能判出松岭/竹溪（下次同步会入库）

    const k = keep.get(r.docNo);
    const item = {
      docNo: r.docNo, fdId: r.fdId, title, applicant: r.person, endTime: r.endTime,
      mydoc: r.mydoc || '', processType: PT_CN[ptAuto] || ptAuto,
      pt: ptAuto,
      amount: f.amount != null ? Math.round(f.amount * 100) : titleAmount(title),
      invCount: k ? k.c : 0, invAmount: k ? (k.s || 0) : 0,
      projectGuess: hit.otherName || '', guessVia: hit.via || '',
      projName: String(fields['项目名称'] || ''),
      costDept: String(fields['成本归集部门'] || ''),
      unitFill: u.fill || '', unitPeer: u.peer || '',
      deptHint: OUR_DEPT.test(title) ? 'department' : '',
    };
    if (hit.otherName) inferred.push(item);
    else needing.push(item);
  }

  // 排序：有票的先（票已进易税但单没入库，最急），再按结束时间倒序
  const sorter = (a, b) => (b.invCount - a.invCount) || String(b.endTime).localeCompare(String(a.endTime));
  needing.sort(sorter);
  inferred.sort(sorter);
  ignored.sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)));

  const data = {
    needing,
    inferred,
    ignored,
    // 已推算的按项目分组：梅园新岭 50、南区示例 13…方便「整组忽略」而不是逐张点
    inferredGroups: (() => {
      const m = new Map();
      for (const x of inferred) {
        const k = x.projectGuess || '(未识别)';
        m.set(k, (m.get(k) || 0) + 1);
      }
      return [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    })(),
    counts: {
      needing: needing.length,
      inferred: inferred.length,
      ignored: ignored.length,
      total: needing.length + inferred.length,
    },
    skipped,
    generatedAt: now(),
    fetchedAt: done.meta && done.meta.fetchedAt || null,
  };
  _cache = { mtime, dCount, at: Date.now(), data };
  return data;
}

/** 校验项目 key */
function assertProject(project) {
  const cfg = cfgMod.load();
  const keys = (cfg.books.books || []).filter(b => b.inScope).map(b => b.key);
  if (!keys.includes(project)) {
    const e = new Error(`项目只能是 ${keys.join(' / ')}，收到「${project}」`);
    e.code = 'BAD_PROJECT';
    throw e;
  }
  return project;
}

/** 从快照里取一张单据的完整行（判定时要用 fdId 定位表单/单位） */
function findRow(docNo) {
  const done = oaFetcher.fetchDone({ mode: 'snapshot' });
  const rows = done.rows.filter(r => r.docNo === docNo);
  if (!rows.length) {
    const e = new Error(`OA 快照里没有单据 ${docNo}（可能已撤回或不属于我的流程）`);
    e.code = 'DOC_NOT_FOUND';
    throw e;
  }
  return rows;
}

/**
 * 判定归属：写决定 → 入库 → 建票关系 → 重算状态
 * @param {{docNo:string, project:string, processType?:string, note?:string, apply?:boolean, by?:string}} opt
 */
function judge(opt = {}) {
  const docNo = String(opt.docNo || '').trim();
  if (!docNo) { const e = new Error('缺少 docNo'); e.code = 'BAD_INPUT'; throw e; }
  const project = assertProject(String(opt.project || '').trim());
  const apply = opt.apply === true;
  const rows = findRow(docNo);
  const fdId = rows[0].fdId;

  const plan = { docNo, project, processType: opt.processType || null, fdId, apply };

  if (!apply) {
    // 预演：告诉前端会往哪个项目放、会不会建票关系
    const lines = all(`SELECT DISTINCT l.inv_no, i.id invoice_id, i.invoice_no
      FROM yishui_invoice_line l JOIN invoice i ON i.invoice_no = l.inv_no WHERE l.keep_no=?`, [docNo]);
    return { ...plan, dryRun: true, invoices: lines.map(x => x.invoice_no), willInsert: true };
  }

  const ts = now();
  const out = tx(() => {
    run(`INSERT INTO oa_pending_decision (doc_no, fd_id, decision, project, process_type, note, decided_by, decided_at, created_at)
         VALUES (?,?, 'judged', ?,?,?,?,?,?)
         ON CONFLICT(doc_no) DO UPDATE SET decision='judged', project=excluded.project,
           process_type=excluded.process_type, note=excluded.note,
           decided_by=excluded.decided_by, decided_at=excluded.decided_at`,
      [docNo, fdId, project, opt.processType || null, opt.note || null, opt.by || defaultOperator(), ts, ts]);

    // 用与同步完全相同的标准化链路（带 override），保证字段口径与自动入库一致
    const cfg = cfgMod.load();
    const forms = readJsonSafe(path.join(V1, 'oa_form.json'), { forms: {} }).forms || {};
    const units = readJsonSafe(path.join(V1, 'oa_units.json'), { units: {} }).units || {};
    const overrides = projectOverrides();
    const { docs } = normalizeOaRows({
      doneRows: rows, forms, units,
      processTypes: cfg.rules.processTypes.types,
      scope: new Set(cfgMod.scopeBooks(cfg.books)),
      books: cfg.books.books || [],
      projectOverrides: overrides,
      processTypeOverrides: processTypeOverrides(),
    });
    const doc = docs.find(x => x.docNo === docNo);
    if (!doc) {
      const e = new Error('判定后仍无法入库（可能被剔除清单命中或金额/分类缺失）');
      e.code = 'CANNOT_UPSERT';
      throw e;
    }
    const r = oaRepo.upsertDocs([doc]);
    return { ...r, oaId: get('SELECT id FROM oa_document WHERE doc_no=?', [docNo]).id };
  });

  // 建票关系（腿 2：易税报账单号 = 单据号），只处理这一张单
  const ptCfg = (cfgMod.load().rules.processTypes.types || {});
  const inPool = t => !(ptCfg[t] && (ptCfg[t].poolEligible === false || ptCfg[t].needsInvoice === false));
  let linked = 0;
  if (inPool(get('SELECT process_type t FROM oa_document WHERE id=?', [out.oaId]).t)) {
    const lines = all(`SELECT DISTINCT i.id invoice_id FROM yishui_invoice_line l
      JOIN invoice i ON i.invoice_no = l.inv_no WHERE l.keep_no=?`, [docNo]);
    for (const it of lines) {
      const res = invoiceRepo.linkOaInvoice(out.oaId, it.invoice_id, {
        source: 'auto_docno', confidence: 95,
        matchedBy: `易税报账单号 ${docNo} = OA 单据号`, ruleVersion: 'p3-v1',
      });
      if (res.created) linked++;
    }
  }

  // 重算这一张单的状态
  let status = null;
  try {
    const ref = statusService.refreshPage({ docIds: [out.oaId], apply: true });
    status = ref.items && ref.items[0] ? ref.items[0].status : null;
  } catch (e) { status = null; }

  _cache = null;
  return { ...plan, dryRun: false, ...out, linked, status, ok: true };
}

/**
 * 忽略：申请人误提交给我 / 与我无关。
 * 单据本来就没入库，所以只写标记，不动物业数据。
 */
function ignore(opt = {}) {
  const docNo = String(opt.docNo || '').trim();
  if (!docNo) { const e = new Error('缺少 docNo'); e.code = 'BAD_INPUT'; throw e; }
  const apply = opt.apply === true;
  const rows = findRow(docNo);
  if (!apply) return { docNo, fdId: rows[0].fdId, dryRun: true, willIgnore: true };

  const ts = now();
  run(`INSERT INTO oa_pending_decision (doc_no, fd_id, decision, project, process_type, note, decided_by, decided_at, created_at)
       VALUES (?,?, 'ignored', NULL, NULL, ?,?,?,?)
       ON CONFLICT(doc_no) DO UPDATE SET decision='ignored', project=NULL, process_type=NULL,
         note=excluded.note, decided_by=excluded.decided_by, decided_at=excluded.decided_at`,
    [docNo, rows[0].fdId, opt.note || null, opt.by || defaultOperator(), ts, ts]);
  _cache = null;
  return { docNo, dryRun: false, ok: true, decision: 'ignored' };
}

/** 撤销：把决定删掉，单据回到池子里 */
function restore(opt = {}) {
  const docNo = String(opt.docNo || '').trim();
  if (!docNo) { const e = new Error('缺少 docNo'); e.code = 'BAD_INPUT'; throw e; }
  const apply = opt.apply === true;
  const d = get('SELECT * FROM oa_pending_decision WHERE doc_no=?', [docNo]);
  if (!d) return { docNo, ok: true, noop: true };
  if (!apply) return { docNo, dryRun: true, willRestore: true, from: d.decision };
  run('DELETE FROM oa_pending_decision WHERE doc_no=?', [docNo]);
  _cache = null;
  // 判定过的单据已经入库了，撤销判定不会删单（那属于「删除单据」的高风险动作，另开入口）
  return { docNo, ok: true, from: d.decision, stillInDb: !!get('SELECT 1 x FROM oa_document WHERE doc_no=?', [docNo]) };
}

module.exports = { pool, judge, ignore, restore, projectOverrides, processTypeOverrides, decisions };
