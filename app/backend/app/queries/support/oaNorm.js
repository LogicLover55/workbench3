'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// OA 标准化：v1 抓取行 → oa_document 标准对象
// 口径与 P1 迁移完全一致（否则同步会把已入库单据改错）
const classify = require('../support/rules').processClassify;
const cfgMod = require('../support/config');
const costAttribution = require('../../../domain/rules/costAttribution');
const { toCents } = require('./money');
const { toDate, toDateTime } = require('./date');

function titleAmount(title) {
  const m = String(title || '').match(/([\d,]+(?:\.\d+)?)\s*元/);
  return m ? toCents(m[1].replace(/,/g, '')) : null;
}

/**
 * @param {object} p
 * @param {Array}  p.doneRows  oa_done.json 的 rows
 * @param {object} p.forms     oa_form.json 的 forms（fdId → {amount,...}）
 * @param {object} p.units     oa_units.json 的 units（fdId → {fill,...}）
 * @param {object} p.processTypes  config/rules/process-types.json 的 types
 * @param {Set}    p.scope     项目白名单
 * @returns {{docs:Array, stats:object}}
 */
/**
 * 项目名匹配：账簿关键词 / 账簿项目名（口径同 v1 oa_view.projectMatch）
 * 2026-11-11 收口到 cfgMod.matchBook：多账簿后要支持 exclude（枫林 43MW 排除 490MW 升压站），
 * 抓取侧 fetchers/oa.projectOf 也调同一个函数，避免两处口径漂移。
 */
function projectMatch(name, books) {
  return cfgMod.matchBook(name, books);
}

// ---------------------------------------------------------------------------
// 项目归属判定（唯一口径，2026-11-09 用户定）
//
// 判定顺序（先命中先返回）：
//   1. 标题                 —— 标题里就写了项目名的最可靠
//   2. 表单「项目名称」      —— 用户口径：「我发起的单据里边都有项目名称」
//                              （XMBZJJHSQ / KPSQ / PTWTFKSQ 等标准流程都有这个字段）
//   3. 表单「财务组织 / 付款方财务组织 / 所属部门 / 申请单位 / 报销单位」
//                          —— 值形如「【示例建工】示例发电改造项目」
//   4. 单位「填制单位」→「往来单位」
//                          —— 用户口径：「转账通知单填制单位是机关的，要看往来单位」
//                              两者都过一遍账簿匹配，机关/公司名天然匹配不上，等于自动跳过
//   5. 表单「成本归集部门」 —— 携程差旅申请单的项目只写在这里
//
// 全部落空时再判一次「是否写得像个具体项目（但不在松岭/竹溪）」，
// 是则返回 otherName（范围外·其他项目），否则 otherName=null（真判不出 → 进待判池）。
// ---------------------------------------------------------------------------

// 2026-12-23：项目名抽取/字段清单迁到 config/rules/project-resolve.json，
// 与写入侧 syncDaily 共用 domain/rules/projectResolve.js（两处不再各写一份正则）。
const projectResolve = require('../../../domain/rules/projectResolve');
const projectRules = () => cfgMod.load().rules;

/**
 * 从一段文字里抽出「具体项目名」。不是项目（公司名、机关、部门、单据名）时返回 null。
 * @param {string} s
 * @returns {string|null}
 */
function extractProjectName(s) {
  return projectResolve.extractProjectName(s, projectRules());
}

/** 表单里可能写着项目名的字段（按可信度排序；含 2026-12-23 新增的「部门名称」） */
function projectFields() {
  return projectResolve.fields(projectRules());
}

/** 从标题里抽项目名：标题格式多为「类型-单位-项目/部门-人-日期」，只按「-」分段逐段试 */
function projectNameFromTitle(title) {
  return projectResolve.projectNameFromTitle(title, projectRules());
}

/**
 * 判定单据的项目归属。
 * @returns {{project:string|null, otherName:string|null, via:string|null}}
 *   project  落在 scope 内的账簿 key（proj_a/proj_b）
 *   otherName 能看出是具体项目、但不在范围内时的项目名
 *   via      命中的那一路，便于排查
 */
function resolveProject({ title, docNo = '', fields = {}, unit = {}, books = [], scope = null } = {}) {
  const f = fields || {};
  const u = unit || {};
  // 主体前置闸门（2026-12-17，与 syncDaily 同口径）：携程单先按 cost-attribution.json 判示例建工/示例电力
  const caRules = cfgMod.load().rules;
  if (costAttribution.applies({ docNo, title }, caRules)) {
    const j = costAttribution.judge({ costDept: f['成本归集部门'], applyUnit: f['申请单位'] }, caRules);
    if (j.scope === 'out_of_scope') return { project: null, otherName: null, via: 'costAttribution' };
  }
  const pFields = projectFields();
  const steps = [
    ['title', title],
    ['form.projectName', f[pFields[0]]],
  ];
  for (const key of pFields.slice(1)) steps.push(['form.org', f[key]]);
  steps.push(['unit.fill', u.fill], ['unit.peer', u.peer], ['form.costDept', f['成本归集部门']]);

  for (const [via, val] of steps) {
    const k = projectMatch(val, books);
    if (k && (!scope || scope.has(k))) return { project: k, otherName: null, via };
  }
  for (const [via, val] of steps) {
    // 标题不整条当项目名：只从「-」分段里挑一段像项目的（段长 ≤ 30，避免把整条标题或金额串进来）
    if (via === 'title') {
      const nm = projectNameFromTitle(val);
      if (nm) return { project: null, otherName: nm, via };
      continue;
    }
    const nm = extractProjectName(val);
    if (nm) return { project: null, otherName: nm, via };
  }
  return { project: null, otherName: null, via: null };
}

function normalizeOaRows({ doneRows, forms = {}, units = {}, processTypes = {}, scope, books = [], projectOverrides = null, processTypeOverrides = null, projectHints = null }) {
  const stats = {
    input: (doneRows || []).length,
    outOfScope: 0,
    dedupDocNo: 0,
    excluded: 0,
    noAmount: 0,
    amountFromForm: 0,
    amountFromTitle: 0,
  };

  // 1. 项目过滤 + 单号去重（同单号多 fdId 取 endTime 最新，但保留组内全部 fdId）
  //    项目判定统一走 resolveProject（见上方说明），只在标题判不出时才兜底，不覆盖已判对的行。
  //    历史坑：转账通知单（ZZTZD）标题不带项目名、携程差旅申请单（CLSQD）标题只写部门，
  //    都会被判成「其他」而丢进 outOfScope —— ZZTZD 靠填制/往来单位救回，
  //    CLSQD 靠表单「成本归集部门」救回（2026-11-09 ID0048 票 580 成孤儿即此因）。
  const BOOK_BY_KEY = Object.fromEntries((books || []).map(b => [b.key, b]));
  const seen = new Map();
  for (const r of doneRows || []) {
    // 人工判定优先（oa_pending_decision 里 decision='judged' 的单据）：口径由人定了就不再自动推翻
    const manual = projectOverrides && typeof projectOverrides.get === 'function'
      ? projectOverrides.get(r.docNo) : null;
    let proj = manual || r.project;
    if (manual) stats.projectManual = (stats.projectManual || 0) + 1;
    else if (!scope.has(proj)) {
      const u = units[r.fdId] || {};
      const f = forms[r.fdId] || {};
      const hit = resolveProject({ title: r.title, docNo: r.docNo, fields: f.fields, unit: u, books, scope });
      if (hit.project) {
        proj = hit.project;
        stats.projectFixed = (stats.projectFixed || 0) + 1;
        stats.projectFixedBy = stats.projectFixedBy || {};
        stats.projectFixedBy[hit.via] = (stats.projectFixedBy[hit.via] || 0) + 1;
      } else if (projectHints && projectHints.get && scope.has(projectHints.get(r.fdId))) {
        // 兜底（2026-11-12 用户第 2 条）：转账通知单项目在「待发转账」批次明细里就是确定的，
        // fdId 一一对应。10 月之后的单没有「填制单位/往来单位」缓存，靠这里才判得出来。
        proj = projectHints.get(r.fdId);
        stats.projectFixed = (stats.projectFixed || 0) + 1;
        stats.projectFixedBy = stats.projectFixedBy || {};
        stats.projectFixedBy.transfer_batch = (stats.projectFixedBy.transfer_batch || 0) + 1;
      }
    }
    if (!scope.has(proj)) { stats.outOfScope++; continue; }
    // 期间起点（v2.1.37）：账簿业务交接前的单据不入本期（枫林 2026-07 交接，7 月前由前任负责）。
    // 起点取 books.json 的 periodFrom，未配则取 fiscalYears 最早一年的 1 月——跨年老单据（如梅园 2025）
    // 若放进来，永远配不上 2026 年起的凭证，只会堆成假异常。
    const b = BOOK_BY_KEY[proj] || {};
    const from = b.periodFrom || ((b.fiscalYears && b.fiscalYears.length) ? `${b.fiscalYears[0]}-01` : null);
    const ym = String(r.endTime || '').slice(0, 7);
    if (from && /^\d{4}-\d{2}$/.test(ym) && ym < from) {
      stats.beforePeriodStart = (stats.beforePeriodStart || 0) + 1;
      stats.beforePeriodStartBy = stats.beforePeriodStartBy || {};
      stats.beforePeriodStartBy[proj] = (stats.beforePeriodStartBy[proj] || 0) + 1;
      continue;
    }
    const row = proj === r.project ? r : Object.assign({}, r, { project: proj });
    const cur = seen.get(r.docNo);
    if (!cur) { seen.set(r.docNo, { rep: row, fds: [r.fdId] }); continue; }
    stats.dedupDocNo++;
    cur.fds.push(r.fdId);
    if (String(row.endTime || '') > String(cur.rep.endTime || '')) cur.rep = row;
  }

  // 2. 剔除清单 + 分类 + 金额 + 需票
  const docs = [];
  for (const { rep: r, fds } of seen.values()) {
    // 人工在待判池里选了模块 → 以人选的为准（用户口径：「挂在哪个项目、哪个模块下」都要能定）
    const manualPt = processTypeOverrides && typeof processTypeOverrides.get === 'function'
      ? processTypeOverrides.get(r.docNo) : null;
    const processType = manualPt || classify.classify(r.title, r.docNo);
    if (processType === null) { stats.excluded++; continue; }

    // 表单/单位按 fdId 存：代表行取不到时回退到同单号的其他 fdId
    const pickFrom = (map) => {
      for (const fd of fds) { if (map[fd]) return { v: map[fd], fd }; }
      return { v: null, fd: null };
    };
    const fHit = pickFrom(forms);
    const f = fHit.v;
    let amount = f && f.amount != null ? toCents(f.amount) : null;
    let amountSource = null;
    if (amount !== null) { amountSource = 'form'; stats.amountFromForm++; }
    else {
      const t = titleAmount(r.title);
      if (t !== null) { amount = t; amountSource = 'title'; stats.amountFromTitle++; }
      else stats.noAmount++;
    }

    const uHit = pickFrom(units);
    const unit = uHit.v;
    const pt = processTypes[processType] || {};
    docs.push({
      docNo: r.docNo,
      fdId: r.fdId,
      processType,
      categoryV1: r.category || null,
      title: r.title || null,
      applicant: r.person || null,
      department: unit && unit.fill ? unit.fill : null,
      project: r.project,
      amountCents: amount,
      amountSource,
      businessDate: toDate(r.createTime),
      completedAt: toDateTime(r.endTime),
      needsInvoiceAuto: pt.needsInvoice === true ? 1 : 0,
      missingAction: pt.missingAction || 'ask_manual',
      sourceUpdatedAt: toDateTime(r.endTime),
      altFdIds: fds.filter(fd => fd !== r.fdId),
    });
  }

  stats.toSync = docs.length;
  return { docs, stats };
}

module.exports = { normalizeOaRows, titleAmount, projectMatch, extractProjectName, projectNameFromTitle, resolveProject, PROJECT_FIELDS: projectFields() };
