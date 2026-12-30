'use strict';
/**
 * 新建账套 · 三源发现（2026-12-20 阶段 7）
 *
 * 纯函数为主：输入关键词 + 三个源（易税项目 / NCC 账簿 / OA 单据），输出候选清单与冲突标注；
 * 数据加载在文件末尾的 loader 里（只读：本地配置快照、本地缓存文件、只读库），
 * 联网抓取放在 localwrite/books.js（本模块不 require 网关 / 不起子进程）。
 *
 * 三个源：
 *   ① 易税项目：config/yishui-projects.json 快照（联网时由 localwrite 用实时接口覆盖）
 *   ② NCC 账簿：app/data/ncc/accbooks.json 缓存（AccBookTreeRef.do 抓取结果；没有缓存时 status=missing）
 *   ③ OA 单据：oa_document 标题/项目字段近 12 个月命中样本（只读库）
 */
const fs = require('node:fs');
const path = require('node:path');
const { rt } = require('./_runtime');

const squash = (s) => String(s == null ? '' : s).replace(/[\s\u3000]+/g, '');
const KEY_RE = /^[a-z][a-z0-9_]*$/;

/** 去掉【示例建工】这类前缀、-基准账簿 后缀与末尾「项目」二字，留下可读的项目名核心 */
function coreName(name) {
  let s = String(name || '').trim();
  s = s.replace(/^[【\[][^】\]]{1,20}[】\]]/, '');
  s = s.replace(/[-—_]\s*基准账簿\s*$/, '');
  s = s.replace(/\s*项目$/, '');
  return s.trim();
}

/** 关键词命中打分（0 = 不命中） */
function scoreOf(keyword, name) {
  const k = squash(keyword);
  const n = squash(name);
  if (!k || !n) return 0;
  if (n === k) return 100;
  const c = squash(coreName(name));
  if (c && c === k) return 95;
  if (c && c.includes(k)) return 85;
  if (n.includes(k)) return 75;
  if (c && c.length >= 2 && k.includes(c)) return 65;
  return 0;
}

/** 建议关键词：用户输入 + 命中名称的核心名（去重、2–30 字、最多 8 个） */
function suggestKeywords(keyword, names) {
  const out = [];
  const add = (s) => {
    const v = String(s == null ? '' : s).trim();
    if (v && v.length >= 2 && v.length <= 30 && !out.includes(v)) out.push(v);
  };
  add(keyword);
  for (const n of names || []) add(coreName(n));
  return out.slice(0, 8);
}

function usedByYishui(proId, books) {
  const id = String(proId == null ? '' : proId);
  const b = (books || []).find(x => String((x.yishui || {}).proId || '') === id && id);
  return b ? b.key : null;
}
function usedByNcc(name, books) {
  const n = squash(name);
  const b = (books || []).find(x => squash((x.ncc || {}).name || '') === n && n);
  return b ? b.key : null;
}
function keywordTakenBy(keyword, books) {
  const k = squash(keyword);
  if (!k) return [];
  return (books || []).filter(b => (b.keywords || []).some(w => squash(w) === k)).map(b => b.key);
}

/**
 * 三源发现（纯函数）
 * @param {object} o
 *   keyword       用户输入的关键词
 *   books         books.json#books（当前已配置账簿，用于冲突标注）
 *   yishui        {items:[{proId,proName,proCode,deptId,deptName,company}], source, error}
 *   ncc           {items:[{name,pk,orgPk,orgPkV,voucherTypePk}], source, error}
 *   oa            {items:[{id,docNo,title,project,businessDate}], error}
 *   oaLimit       样本条数上限（默认 20）
 */
function discover(o = {}) {
  const keyword = String(o.keyword == null ? '' : o.keyword).trim();
  const books = o.books || [];
  const ys = o.yishui || { items: [] };
  const nc = o.ncc || { items: [] };
  const oa = o.oa || { items: [] };
  const limit = Number.isInteger(o.oaLimit) && o.oaLimit > 0 ? o.oaLimit : 20;
  const kw = squash(keyword);

  const yItems = (ys.items || []).map(x => {
    const score = kw ? scoreOf(keyword, x.proName) : 0;
    return {
      proId: String(x.proId || ''), proName: String(x.proName || ''), proCode: x.proCode || null,
      deptId: x.deptId == null ? null : String(x.deptId), deptName: x.deptName || null,
      company: x.company || null, usedBy: usedByYishui(x.proId, books), score,
    };
  }).filter(x => x.proId && x.proName && (!kw || x.score > 0))
    .sort((a, b) => b.score - a.score || a.proName.localeCompare(b.proName));

  const nItems = (nc.items || []).map(x => {
    const score = kw ? scoreOf(keyword, x.name) : 0;
    return {
      name: String(x.name || ''), pk: x.pk || null, orgPk: x.orgPk || null, orgPkV: x.orgPkV || null,
      voucherTypePk: x.voucherTypePk || null, usedBy: usedByNcc(x.name, books), score,
    };
  }).filter(x => x.name && (!kw || x.score > 0))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  const oaAll = (oa.items || []).map(x => ({
    id: x.id, docNo: x.docNo || null, title: String(x.title || ''),
    project: x.project || null, businessDate: x.businessDate || null,
    score: kw ? Math.max(scoreOf(keyword, x.title), scoreOf(keyword, x.project || '')) : 0,
  })).filter(x => !kw || x.score > 0);
  const oaSorted = oaAll.slice().sort((a, b) => String(b.businessDate || '').localeCompare(String(a.businessDate || '')));
  const oaSample = oaSorted.slice(0, limit);

  const hitNames = nItems.map(x => x.name).concat(yItems.map(x => x.proName));
  return {
    keyword,
    keywords: suggestKeywords(keyword, hitNames),
    keywordTakenBy: keywordTakenBy(keyword, books),
    sources: {
      yishui: {
        label: '易税项目',
        status: ys.error ? (ys.source === 'snapshot' ? 'fallback' : 'error') : (ys.source === 'yishui' ? 'ok' : 'fallback'),
        source: ys.source || 'snapshot',
        error: ys.error || null,
        count: yItems.length,
        items: yItems,
      },
      ncc: {
        label: 'NCC 账簿',
        // 有候选：实时抓取=ok / 本地缓存=cache；一条都没有=missing（实时失败但有缓存时仍显示缓存并附错误说明）
        status: (nc.items || []).length ? (nc.source === 'ncc' ? 'ok' : 'cache') : 'missing',
        source: nc.source || 'cache',
        error: nc.error || null,
        count: nItems.length,
        items: nItems,
      },
      oa: {
        label: 'OA 单据',
        status: oa.error ? 'error' : 'ok',
        error: oa.error || null,
        count: oaSample.length,
        hitCount: oaAll.length,
        items: oaSample,
      },
    },
  };
}

/**
 * 校验待保存草稿（纯函数）
 * @returns {{ok:boolean, checks:Array<{key,label,level:'error'|'warn'|'info',ok:boolean,message}>}}
 */
function verifyDraft({ draft, books, yishui, ncc } = {}) {
  const d = draft || {};
  const list = books || [];
  const checks = [];
  const add = (key, label, level, ok, message) => checks.push({ key, label, level, ok: !!ok, message });

  const key = String(d.key || '').trim();
  add('key', '账套编码', 'error', KEY_RE.test(key), KEY_RE.test(key) ? `编码 ${key} 可用` : '编码须以小写字母开头，只含小写字母/数字/下划线');
  const dupKey = list.some(b => b.key === key);
  add('keyUnique', '编码不重复', 'error', !dupKey, dupKey ? `编码 ${key} 已存在` : '未与已有账套冲突');

  const label = String(d.label || '').trim();
  add('label', '简称', 'error', !!label, label ? `简称 ${label}` : '简称必填');

  const pk = String(d.pk || '').trim();
  const pkUsed = list.find(b => String(b.pk || '') === pk && pk && b.key !== key);
  add('pk', 'NCC 账簿主键', 'error', !!pk && !pkUsed, !pk ? 'NCC 账簿主键（pk）必填' : (pkUsed ? `主键已被 ${pkUsed.key} 占用` : '主键未占用'));

  const ys = d.yishui || {};
  const proId = String(ys.proId || '').trim();
  const proIdOk = /^\d+$/.test(proId);
  const proUsed = list.find(b => String((b.yishui || {}).proId || '') === proId && proId && b.key !== key);
  add('yishui.proId', '易税项目 ID', 'error', proIdOk && !proUsed,
    !proIdOk ? '易税项目 ID 须为数字' : (proUsed ? `易税项目 ${proId} 已被 ${proUsed.key} 占用` : '易税项目 ID 可用'));

  const ysItems = (yishui && yishui.items) || null;
  if (ysItems && ysItems.length) {
    const hit = ysItems.find(x => String(x.proId) === proId);
    add('yishui.match', '易税项目核对', 'warn', !!hit,
      hit ? `易税项目名：${hit.proName}` : `易税项目清单里找不到 proId ${proId || '（空）'}，请确认`);
    if (hit && ys.proName && squash(hit.proName) !== squash(ys.proName)) {
      add('yishui.proName', '易税项目名称一致', 'warn', false, `草稿名称与易税项目名不一致：${ys.proName} ≠ ${hit.proName}`);
    }
  } else {
    add('yishui.match', '易税项目核对', 'info', false, '易税清单未取到（离线快照/接口不可用），项目 ID 需人工核对');
  }

  const nccName = String((d.ncc || {}).name || '').trim();
  add('ncc.name', 'NCC 账簿名称', 'error', !!nccName, nccName ? `NCC 账簿：${nccName}` : 'NCC 账簿名称必填');
  const orgPk = String((d.ncc || {}).orgPk || '').trim();
  add('ncc.orgPk', 'NCC 业务单元主键', 'error', !!orgPk, orgPk ? `业务单元 ${orgPk}` : 'NCC 业务单元主键（orgPk）必填（写凭证 head 必需）');
  const ncItems = (ncc && ncc.items) || null;
  if (ncItems && ncItems.length) {
    const hit = ncItems.find(x => squash(x.name) === squash(nccName));
    add('ncc.match', 'NCC 账簿核对', 'warn', !!hit, hit ? `NCC 缓存里有同名账簿${hit.pk ? `（pk ${hit.pk}）` : ''}` : 'NCC 账簿缓存里找不到同名账簿，请确认名称与主键');
    if (hit && hit.pk && pk && String(hit.pk) !== pk) {
      add('ncc.pk', 'NCC 主键一致', 'warn', false, `草稿主键 ${pk} 与缓存里该账簿主键 ${hit.pk} 不一致`);
    }
  } else {
    add('ncc.match', 'NCC 账簿核对', 'info', false, 'NCC 账簿缓存未取到（未抓取/离线），名称与主键需人工核对');
  }

  const kws = Array.isArray(d.keywords) ? d.keywords.map(x => String(x || '').trim()).filter(Boolean) : [];
  add('keywords', '项目关键词', 'error', kws.length > 0, kws.length ? `关键词：${kws.join('、')}` : '至少填一个项目关键词（OA 识别项目用）');
  const taken = kws.flatMap(w => keywordTakenBy(w, list).filter(k => k !== key).map(k => `${w}→${k}`));
  if (taken.length) add('keywordsUnique', '关键词不与其他账套冲突', 'warn', false, `关键词已被占用：${taken.join('；')}`);

  const years = Array.isArray(d.fiscalYears) ? d.fiscalYears.filter(y => Number.isInteger(y)) : [];
  add('fiscalYears', '年度', 'warn', years.length > 0, years.length ? `年度：${years.join('、')}` : '未填年度，将按当前年度处理');

  const ok = checks.every(c => !(c.level === 'error' && !c.ok));
  return { ok, checks };
}

// ---------------- 只读加载（本地快照 / 缓存 / 只读库） ----------------

function configDir() { return path.join(rt().root, 'config'); }

function loadYishuiSnapshot() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(configDir(), 'yishui-projects.json'), 'utf8'));
    const items = (j.common || []).filter(p => p && p.proId).map(p => ({
      proId: String(p.proId), proName: String(p.proName || '').trim(), proCode: p.proCode || null,
      deptId: p.deptId == null ? null : String(p.deptId), deptName: p.deptName || null, company: p.company || null,
    }));
    return { items, source: 'snapshot', error: null };
  } catch (e) {
    return { items: [], source: 'snapshot', error: `易税项目快照读取失败：${e.message}` };
  }
}

function flattenNcc(node, out) {
  if (!node) return;
  if (Array.isArray(node)) { for (const x of node) flattenNcc(x, out); return; }
  if (typeof node !== 'object') return;
  const name = node.name || node.accbookname || node.bookName || node.label || null;
  const pk = node.pk || node.pk_accbook || node.pk_book || node.id || null;
  if (name && pk) {
    out.push({
      name: String(name).trim(), pk: String(pk),
      orgPk: node.orgPk || node.pk_org || null, orgPkV: node.orgPkV || node.pk_org_v || null,
      voucherTypePk: node.voucherTypePk || null,
    });
  }
  for (const k of ['children', 'rows', 'items', 'books', 'data', 'list']) if (node[k]) flattenNcc(node[k], out);
}

function loadNccCache() {
  const file = path.join(rt().root, 'data', 'ncc', 'accbooks.json');
  try {
    if (!fs.existsSync(file)) return { items: [], source: 'cache', error: 'NCC 账簿缓存不存在（data/ncc/accbooks.json）' };
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = [];
    flattenNcc(j, out);
    const seen = new Set();
    const items = out.filter(x => (seen.has(x.pk) ? false : (seen.add(x.pk), true)));
    return { items, source: 'cache', error: items.length ? null : 'NCC 账簿缓存为空' };
  } catch (e) {
    return { items: [], source: 'cache', error: `NCC 账簿缓存读取失败：${e.message}` };
  }
}

function loadOa(keyword) {
  const kw = String(keyword == null ? '' : keyword).trim();
  if (!kw) return { items: [], error: null };
  const out = [];
  const seen = new Set();
  const push = (it) => {
    const k = String(it.docNo || it.id || '') + '|' + String(it.title || '').slice(0, 40);
    if (!it.title || seen.has(k)) return;
    seen.add(k); out.push(it);
  };
  const errors = [];
  // ① 已入库 oa_document：只含已配置账套的单据（入库前按项目白名单过滤），带项目归属与业务日期
  try {
    const like = `%${kw}%`;
    const rows = rt().repo.all(
      `SELECT id, doc_no, title, project, business_date FROM v3_oa_document
        WHERE title LIKE ? OR project LIKE ?
        ORDER BY COALESCE(business_date, '') DESC, id DESC LIMIT 300`, [like, like]);
    for (const r of rows) push({ id: r.id, docNo: r.doc_no || null, title: r.title || '', project: r.project || null, businessDate: r.business_date || null });
  } catch (e) { errors.push(`OA 单据表查询失败：${e.message}`); }
  // ② 全量 OA 已办快照 data/oa_myflow.json：未按账套过滤，新建账套（尚未进白名单的项目，如南湖）只能在这里命中
  try {
    const file = path.join(rt().root, 'data', 'oa_myflow.json');
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rows = Array.isArray(j && j.rows) ? j.rows : [];
      const kws = kw.toLowerCase();
      let n = 0;
      for (const r of rows) {
        const title = String(r.title || '');
        const docNo = String(r.docNo || '');
        if (!title.toLowerCase().includes(kws) && !docNo.toLowerCase().includes(kws)) continue;
        const d = String(r.endTime || r.createTime || r.resolveTime || '').slice(0, 10);
        push({ id: r.fdId || docNo || null, docNo: docNo || null, title, project: null, businessDate: d || null, templateName: r.templateName || null });
        if (++n >= 300) break;
      }
    } else {
      errors.push('OA 全量快照不存在（data/oa_myflow.json）');
    }
  } catch (e) { errors.push(`OA 全量快照读取失败：${e.message}`); }
  if (!out.length && errors.length) return { items: [], error: errors.join('；') };
  out.sort((a, b) => String(b.businessDate || '').localeCompare(String(a.businessDate || '')));
  return { items: out.slice(0, 300), error: null };
}

/** 本地三源（无网络）——接口层在此基础上把易税源换成实时结果（若可用） */
function discoverLocal({ keyword, yishui, ncc } = {}) {
  const books = (rt().cfg.books && rt().cfg.books.books) || [];
  return discover({
    keyword,
    books,
    yishui: yishui || loadYishuiSnapshot(),
    ncc: ncc || loadNccCache(),
    oa: loadOa(keyword),
  });
}

function verifyLocal({ draft, yishui } = {}) {
  const books = (rt().cfg.books && rt().cfg.books.books) || [];
  return verifyDraft({
    draft,
    books,
    yishui: yishui || loadYishuiSnapshot(),
    ncc: loadNccCache(),
  });
}

module.exports = {
  KEY_RE, squash, coreName, scoreOf, suggestKeywords, keywordTakenBy,
  discover, verifyDraft,
  loadYishuiSnapshot, loadNccCache, loadOa, discoverLocal, verifyLocal,
};
