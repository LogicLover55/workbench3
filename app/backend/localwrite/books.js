'use strict';
/**
 * 新建账套（2026-12-20 阶段 7）
 *
 *   POST /api/settings/books/discover   三源发现（关键词 → 易税项目 / NCC 账簿 / OA 单据候选；不落盘）
 *   POST /api/settings/books/verify     校验待保存草稿（不落盘）
 *   POST /api/settings/books            保存新账套（默认预演，body.apply===true 才写）
 *   POST /api/settings/books/reload     手工改完 config/books.json 后热重载内存配置
 *
 * 保存做的事（apply:true）：
 *   ① 备份 config/books.json / rules/transfer-boards.json / yishui-projects.json 到 backup/config/books_<时间戳>_*.json
 *   ② 追加 config/books.json#books + scope.books
 *   ③ 追加 config/rules/transfer-boards.json#boards（body.addTransferBoard !== false）
 *   ④ 追加 config/yishui-projects.json#common（body.addYishuiCommon !== false，proId 已存在则跳过）
 *   ⑤ 用 config.validate 全量校验新配置（不通过 → 回滚备份）
 *   ⑥ 热重载内存配置（config.reload + 读模型 reloadCfg + 本地写 cfg 缓存）
 *   ⑦ ncc_book 镜像落库 + operation_log('book.create')
 * 不建项目档案（档案有必填项，留给「项目维护」页填写）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { cfg, withWriteTx, now, logOperation, err, resetCfgCache } = require('./_core');
const BD = require('../app/queries/booksDiscover');

function appRoot() { return cfg().root; }

function stampOf(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readJsonFile(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** NCC 账簿缓存文件路径 */
function nccCacheFile() { return path.join(appRoot(), 'data', 'ncc', 'accbooks.json'); }

/** 把 AccBookTreeRef.do 的 datarows 归一成缓存格式（name/pk/orgPk/...），写 data/ncc/accbooks.json */
function normalizeAccBooks(rows) {
  return (rows || []).map(x => {
    const n = (x && x.nodeData) || {};
    return {
      pk: String(x.refpk || x.key || n.pk_accountingbook || ''),
      name: String(x.name || x.title || n.refname || '').trim(),
      code: x.refcode || x.code || n.refcode || null,
      financeorgname: n.financeorgname || null,
      orgPk: n.pk_corp || n.pk_parent_corp || null,
      orgPkV: n.pk_org_v || null,
    };
  }).filter(x => x.pk && x.name);
}

/** 实时拉 NCC 账簿树并刷新缓存（失败抛错，由调用方决定是否退回缓存） */
async function fetchNccAccBooks(timeoutMs = 15000) {
  const apiDir = require('../lib/selfpaths').nccApiDir(process.env.NCC_API_DIR);
  const client = require(path.join(apiDir, 'client.js'));
  const body = {
    keyword: '', pid: '', pageInfo: { pageSize: 50, pageIndex: -1 }, isQuickSearch: true,
    queryCondition: { searchFlag: true, isShowUnit: false, isDataPowerEnable: 'Y', DataPowerOperationCode: 'fi', isgrouppower: false },
    refRelyCondition: {},
  };
  const r = await client.post('/nccloud/uapbd/ref/AccBookTreeRef.do', body, { busiaction: '账簿参照' });
  if (r && (r.__err || r.error)) throw new Error(String(r.__err || (r.error && r.error.message) || 'NCC 账簿参照返回错误').slice(0, 200));
  const items = normalizeAccBooks((r && r.data && r.data.datarows) || []);
  if (!items.length) throw new Error('NCC 账簿参照返回空清单');
  const file = nccCacheFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { fetchedAt: now(), source: 'NCC AccBookTreeRef.do', count: items.length, items });
  return items;
}

/** NCC 源：测试进程或实时失败时退回本地缓存（缓存缺失则标 missing） */
async function nccSource() {
  let liveErr = null;
  try {
    if (!require('../gateway/runtime').inTestRunner()) {
      const items = await fetchNccAccBooks();
      return { items, source: 'ncc', error: null };
    }
    liveErr = '测试进程跳过实时抓取';
  } catch (e) { liveErr = e && e.message ? e.message : String(e); }
  const snap = BD.loadNccCache();
  if (liveErr && snap.items && snap.items.length) snap.error = `NCC 实时接口不可用，已用本地缓存：${liveErr}`;
  return snap;
}

/** 易税源：先试实时接口，失败退回本地快照（快照可用但标 fallback） */
async function yishuiSource() {
  let liveErr = null;
  try {
    const ys = require('../gateway/adapters/yishui_real');
    if (typeof ys.listProjects === 'function') {
      const rows = await ys.listProjects(6000);
      const items = (rows || []).map(r => ({
        proId: String(r.invoiceProjectId != null ? r.invoiceProjectId : (r.proId != null ? r.proId : '')),
        proName: String(r.proName || '').trim(),
        proCode: r.proCode || null,
        deptId: r.deptId == null ? null : String(r.deptId),
        deptName: r.deptName || null,
        company: r.pname || null,
      })).filter(x => x.proId && x.proName);
      if (items.length) return { items, source: 'yishui', error: null };
      liveErr = '易税项目接口返回空清单';
    } else {
      liveErr = '易税项目接口客户端不可用';
    }
  } catch (e) { liveErr = e && e.message ? e.message : String(e); }
  const snap = BD.loadYishuiSnapshot();
  if (liveErr) snap.error = `易税实时接口不可用，已用本地快照：${liveErr}`;
  return snap;
}

async function discover({ body } = {}) {
  const b = body || {};
  const keyword = String(b.keyword == null ? '' : b.keyword).trim();
  if (!keyword) throw err('PARAM_INVALID', '请输入项目/账簿关键词（如：示例客户B、示例客户B铝业）');
  const yishui = await yishuiSource();
  const ncc = await nccSource();
  const out = BD.discoverLocal({ keyword, yishui, ncc });
  out.at = now();
  return out;
}

function verify({ body } = {}) {
  const b = body || {};
  const draft = (b.draft && typeof b.draft === 'object') ? b.draft : b;
  return BD.verifyLocal({ draft });
}

function normalizeDraft(d) {
  const src = d && typeof d === 'object' ? d : {};
  const ys = src.yishui && typeof src.yishui === 'object' ? src.yishui : {};
  const nc = src.ncc && typeof src.ncc === 'object' ? src.ncc : {};
  const kws = Array.isArray(src.keywords) ? src.keywords : String(src.keywords || '').split(/[、,，\n]/);
  const years = Array.isArray(src.fiscalYears)
    ? src.fiscalYears.map(Number).filter(Number.isInteger)
    : (src.fiscalYears ? [Number(src.fiscalYears)].filter(Number.isInteger) : []);
  const excl = Array.isArray(src.exclude) ? src.exclude : String(src.exclude || '').split(/[、,，\n]/);
  return {
    key: String(src.key || '').trim(),
    label: String(src.label || '').trim(),
    pk: String(src.pk || nc.pk || '').trim(),
    project: String(src.project || '').trim(),
    abbr: String(src.abbr || '').trim(),
    note: String(src.note || '').trim(),
    periodFrom: src.periodFrom ? String(src.periodFrom).trim() : null,
    projectKeys: Array.isArray(src.projectKeys) ? src.projectKeys.map(x => String(x).trim()).filter(Boolean) : [],
    fiscalYears: years,
    keywords: [...new Set(kws.map(x => String(x || '').trim()).filter(Boolean))],
    exclude: [...new Set(excl.map(x => String(x || '').trim()).filter(Boolean))],
    inScope: src.inScope !== false,
    addTransferBoard: src.addTransferBoard !== false,
    addYishuiCommon: src.addYishuiCommon !== false,
    ncc: {
      name: String(nc.name || src.nccName || '').trim(),
      orgPk: nc.orgPk ? String(nc.orgPk).trim() : null,
      orgPkV: nc.orgPkV ? String(nc.orgPkV).trim() : null,
      voucherTypePk: nc.voucherTypePk ? String(nc.voucherTypePk).trim() : null,
    },
    yishui: {
      proId: String(ys.proId == null ? '' : ys.proId).trim(),
      proName: String(ys.proName || '').trim(),
      proCode: ys.proCode ? String(ys.proCode).trim() : null,
      deptId: ys.deptId != null && ys.deptId !== '' ? String(ys.deptId).trim() : null,
      deptName: ys.deptName ? String(ys.deptName).trim() : null,
      company: ys.company ? String(ys.company).trim() : null,
    },
  };
}

function deriveAbbr(key, used) {
  const letters = String(key || '').replace(/[^a-z0-9]/g, '').toUpperCase();
  let base = letters.slice(0, 2) || 'XX';
  if (!/^[A-Z]/.test(base)) base = 'B' + base.slice(1);
  let abbr = base; let i = 2;
  while (used.has(abbr)) { abbr = base + String(i++); }
  return abbr;
}

function buildNextBooks(cur, draft, operator) {
  const next = JSON.parse(JSON.stringify(cur));
  const scope = next.scope || (next.scope = { mode: 'whitelist', books: [], fiscalYears: [] });
  if (!Array.isArray(scope.books)) scope.books = [];
  if (!Array.isArray(scope.fiscalYears)) scope.fiscalYears = [];
  if (draft.inScope && !scope.books.includes(draft.key)) scope.books.push(draft.key);
  if (!Array.isArray(next.books)) next.books = [];
  const usedAbbr = new Set(next.books.map(b => String(b.abbr || '').toUpperCase()).filter(Boolean));
  const book = {
    key: draft.key,
    label: draft.label,
    pk: draft.pk,
    project: draft.project || draft.label,
    inScope: draft.inScope,
    fiscalYears: draft.fiscalYears.length ? draft.fiscalYears : (scope.fiscalYears.length ? scope.fiscalYears : [new Date().getFullYear()]),
    note: draft.note || `新建账套（${operator}，${now().slice(0, 10)}）`,
    keywords: draft.keywords,
    exclude: draft.exclude,
    ncc: {
      name: draft.ncc.name,
      orgPk: draft.ncc.orgPk,
      orgPkV: draft.ncc.orgPkV,
      voucherTypePk: draft.ncc.voucherTypePk,
      _source: '新建账套向导（NCC 侧字段请按实测核对）',
    },
    yishui: {
      proId: draft.yishui.proId,
      deptId: draft.yishui.deptId,
      proName: draft.yishui.proName || draft.label,
    },
    abbr: draft.abbr || deriveAbbr(draft.key, usedAbbr),
  };
  if (draft.periodFrom) book.periodFrom = draft.periodFrom;
  if (draft.projectKeys.length) book.projectKeys = draft.projectKeys;
  next.books.push(book);
  return next;
}

function buildNextTransferBoards(cur, draft) {
  const next = JSON.parse(JSON.stringify(cur));
  if (!Array.isArray(next.boards)) next.boards = [];
  if (next.boards.some(b => b.key === draft.key)) return { next, changed: false };
  next.boards.push({
    key: draft.key, label: draft.label, issueable: true,
    keywords: draft.keywords.slice(), project: draft.project || draft.label,
  });
  return { next, changed: true };
}

function buildNextYishuiCommon(cur, draft) {
  const next = JSON.parse(JSON.stringify(cur));
  if (!Array.isArray(next.common)) next.common = [];
  const exists = next.common.find(p => String(p.proId) === draft.yishui.proId);
  if (exists) {
    // 已在常用项目清单里（手工补票项目）：只补 book 归属，不重复加行
    if (!exists.book) { exists.book = draft.key; return { next, changed: true, action: 'bind_common' }; }
    return { next, changed: false };
  }
  const group = (next.layouts && Array.isArray(next.layouts.groupOrder) && next.layouts.groupOrder[0]) || '工作台账簿（示例建工）';
  next.common.push({
    proId: draft.yishui.proId,
    proName: draft.yishui.proName || draft.label,
    proCode: draft.yishui.proCode || null,
    deptId: draft.yishui.deptId,
    deptName: draft.yishui.deptName || draft.yishui.proName || draft.label,
    company: draft.yishui.company || null,
    book: draft.key,
    group,
  });
  return { next, changed: true, action: 'append_common' };
}

/** 用真实 config.validate 校验「新 books.json」：克隆当前已校验配置，只替换 books 段 */
function validateCandidate(nextBooks) {
  const base = require('../app/config');
  const c = JSON.parse(JSON.stringify(cfg()));
  c.books = nextBooks;
  base.validate(c);
}

function save({ body, opt } = {}) {
  const b = body || {};
  const apply = b.apply === true;
  const operator = b.operator || 'web';
  const root = (opt && opt.root) || appRoot();
  const noDb = !!(opt && opt.noDb);   // 测试隔离：只写临时目录，不碰数据库
  const cfgDir = path.join(root, 'config');
  const booksFile = path.join(cfgDir, 'books.json');
  const tbFile = path.join(cfgDir, 'rules', 'transfer-boards.json');
  const ysFile = path.join(cfgDir, 'yishui-projects.json');

  if (!fs.existsSync(booksFile)) throw err('PARAM_INVALID', `找不到配置文件：${booksFile}`);
  const curBooks = readJsonFile(booksFile);
  const draft = normalizeDraft(b.draft || b.book || b);

  const v = BD.verifyDraft({
    draft, books: curBooks.books || [],
    yishui: BD.loadYishuiSnapshot(), ncc: BD.loadNccCache(),
  });
  const errors = v.checks.filter(c => c.level === 'error' && !c.ok);
  if (errors.length) {
    const e = err('PARAM_INVALID', errors[0].message, { blockers: errors.map(x => x.message), checks: v.checks });
    throw e;
  }

  const nextBooks = buildNextBooks(curBooks, draft, operator);
  try { validateCandidate(nextBooks); } catch (e) {
    throw err('PARAM_INVALID', `新账套配置校验未通过：${e.message}`);
  }

  const files = [{ file: 'config/books.json', action: 'append_book', key: draft.key }];
  let tbNext = null;
  if (draft.addTransferBoard && fs.existsSync(tbFile)) {
    const r = buildNextTransferBoards(readJsonFile(tbFile), draft);
    if (r.changed) { tbNext = r.next; files.push({ file: 'config/rules/transfer-boards.json', action: 'append_board', key: draft.key }); }
  }
  let ysNext = null;
  if (draft.addYishuiCommon && fs.existsSync(ysFile)) {
    const r = buildNextYishuiCommon(readJsonFile(ysFile), draft);
    if (r.changed) { ysNext = r.next; files.push({ file: 'config/yishui-projects.json', action: r.action || 'append_common', proId: draft.yishui.proId }); }
  }

  const stamp = stampOf();
  const backupDir = path.join(root, 'backup', 'config');
  const backups = [
    { src: booksFile, dst: path.join(backupDir, `books_${stamp}.json`) },
    ...(tbNext ? [{ src: tbFile, dst: path.join(backupDir, `transfer-boards_${stamp}.json`) }] : []),
    ...(ysNext ? [{ src: ysFile, dst: path.join(backupDir, `yishui-projects_${stamp}.json`) }] : []),
  ];

  const preview = {
    apply, key: draft.key, label: draft.label,
    draft, checks: v.checks,
    warnings: v.checks.filter(c => c.level === 'warn' && !c.ok).map(c => c.message),
    files,
    backup: apply ? backups.map(x => path.relative(root, x.dst).replace(/\\/g, '/')) : null,
  };
  if (!apply) return preview;

  // 备份
  fs.mkdirSync(backupDir, { recursive: true });
  for (const bk of backups) fs.copyFileSync(bk.src, bk.dst);

  const rollback = () => {
    try { fs.copyFileSync(backups[0].dst, booksFile); } catch (e) { /* ignore */ }
    if (tbNext) { try { fs.copyFileSync(backups[1].dst, tbFile); } catch (e) { /* ignore */ } }
    if (ysNext) { try { fs.copyFileSync(backups[backups.length - 1].dst, ysFile); } catch (e) { /* ignore */ } }
  };

  try {
    writeJsonAtomic(booksFile, nextBooks);
    if (tbNext) writeJsonAtomic(tbFile, tbNext);
    if (ysNext) writeJsonAtomic(ysFile, ysNext);
    if (root === appRoot()) {
      require('../app/config').reload();
      try { require('../app/queries/_runtime').reloadCfg(); } catch (e) { /* 读模型尚未初始化时忽略 */ }
      resetCfgCache();
    }
  } catch (e) {
    rollback();
    if (root === appRoot()) { try { require('../app/config').reload(); } catch (e2) { /* ignore */ } }
    throw err('PARAM_INVALID', `保存失败，已回滚配置：${e.message}`);
  }

  const book = nextBooks.books.find(x => x.key === draft.key);
  if (!noDb) try {
    withWriteTx((db) => {
      db.prepare(`INSERT INTO ncc_book (key,label,pk,project_name,in_scope,fiscal_years,keywords,note,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(key) DO UPDATE SET
             label=excluded.label, pk=excluded.pk, project_name=excluded.project_name,
             in_scope=excluded.in_scope, fiscal_years=excluded.fiscal_years,
             keywords=excluded.keywords, note=excluded.note, updated_at=excluded.updated_at`)
        .run(book.key, book.label, book.pk, book.project, book.inScope ? 1 : 0,
          JSON.stringify(book.fiscalYears || []), JSON.stringify(book.keywords || []), book.note || null, now());
      logOperation(db, {
        operationType: 'book.create', objectType: 'ncc_book', objectId: book.key,
        before: null,
        after: { key: book.key, label: book.label, pk: book.pk, proId: book.yishui.proId, files: files.map(f => f.file) },
        operator,
      });
    });
  } catch (e) {
    rollback();
    if (root === appRoot()) {
      try { require('../app/config').reload(); } catch (e2) { /* ignore */ }
      resetCfgCache();
    }
    throw err('INTERNAL', `账套配置文件已写入但镜像落库失败，已回滚配置：${e.message}`);
  }

  return Object.assign({}, preview, {
    applied: true,
    book: { key: book.key, label: book.label, abbr: book.abbr, pk: book.pk },
    nextSteps: [
      '到「项目」页填写项目档案（合同额、工期、付款节点等）',
      '到「序时账」页刷新该账套上月序时账（需要 NCC 会话有效）',
      '到「设置 → 账簿」确认 ncc_book 镜像与范围',
    ],
  });
}

/** 手工改完 config/books.json 后热重载（不写文件、不写库） */
function reloadCfg() {
  const fresh = require('../app/config').reload();
  try { require('../app/queries/_runtime').reloadCfg(); } catch (e) { /* ignore */ }
  resetCfgCache();
  return {
    reloadedAt: now(),
    books: (fresh.books.books || []).map(b => b.key),
    scope: (fresh.books.scope && fresh.books.scope.books) || [],
  };
}

module.exports = { discover, verify, save, reloadCfg, normalizeDraft, buildNextBooks, deriveAbbr };
