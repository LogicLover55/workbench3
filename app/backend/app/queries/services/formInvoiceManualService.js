'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 易税「形式发票」手工接口（v2.1.51，2026-11-13 用户第 37 条）
 *
 * 用户口径：设置页给一个口子，填「项目名称 / 形式发票金额 / 期间 / 凭证号 / 科目」，
 * 一键完成「生成金额图 → 易税手工录入 → 采集到项目 → 算抵扣额 → 提交（bookKeep）」。
 * 项目下拉要**包含之前出过报表的全部项目**，因为工作台只跑松岭/梅园/枫林43MW/示例建工竹溪
 * 四本示例建工账簿，另外 4 个同名主体（490MW、电力松岭、电力梅园、电力泽林、电力竹溪）
 * 的业务不在工作台里，但也要能补形式票。
 *
 * 与 formInvoiceService 的差别：那条链路主体是「OA 单据」或「无单据凭证」，项目由账簿推；
 * 这条路**主体是易税项目本身**，期间/凭证号/科目全由人填，不依赖本地凭证数据。
 *
 * 三条铁律沿用：
 *   1. 抵扣额只让易税算（selectType='0'，形式票税额恒 0），工作台不自己按税率算；
 *   2. 每个写动作先算后写：apply!==true 只回预览报文；
 *   3. 提交后回读 listinfo 校验期间/号/费用类型，不认 200。
 */
const fs = require('../support/fs');
const path = require('node:path');
const { execFileSync } = require('../support/deny').child_process;
const { get, all } = require('../support/db');
const invRepo = require('../repositories/invoiceRepo');
const audit = require('../repositories/auditRepo');
const ysapi = require('../support/deny').denyModule('fetchers/ysapi.js');
const pool = require('../support/deny').denyModule('fetchers/yishuiPool.js');
const costMap = require('../support/yishuiCostMap');
const subjRole = require('../support/rules').subjectRole;
const cfgMod = require('../support/config');
const formInvoice = require('./formInvoiceService');
const { todayLocal } = require('../support/libDate');

const VERSION = 'form-manual-v1';
const { APP_ROOT, SNAPSHOT, CONFIG, V21_TOOLS } = require('../support/paths');
const IMG_TOOL = path.join(V21_TOOLS, 'form_invoice_image.js');
const YS_TOOL = path.join(V21_TOOLS, 'yishui_manual_form.mjs');
const IMG_DIR = path.join(SNAPSHOT, 'raw', 'formimg');
const SNAPSHOT_FILE = path.join(CONFIG, 'yishui-projects.json');

/** 易税写动作节流：同一批背靠背调用会被吞（实测 ≥4s 才稳） */
const GAP_MS = Math.max(2000, Number(process.env.YISHUI_WRITE_GAP_MS) || 4000);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function err(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

function yuan(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

/** 常用项目快照（配置读不出来也不影响主流程，只是少一层兜底） */
function snapshot() {
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  } catch (e) {
    return { common: [] };
  }
}

/** proId → 账簿 key（只认 books.json 里 inScope 的四本，其余为 null = 工作台不跑） */
function bookOfProject(proId) {
  const c = cfgMod.booksConfig();
  for (const b of c.books || []) {
    const y = b.yishui || {};
    if (String(y.proId || '') === String(proId)) return b.key;
  }
  return null;
}

let CACHE = null; // { at, items, source, error }
const TTL = 10 * 60 * 1000;

/**
 * 项目清单（v2.1.52，2026-11-13 用户第 39 条）：
 * **只输出 config/yishui-projects.json 的白名单**（9 个），不再把易税 364 项全塞进下拉。
 * 实时接口只用两件事：①校验白名单项目还在不在、名字/部门有没有改；②拿 proCode。
 * 接口挂了就直接用快照，下拉照样能选（这两层兜底别拆）。
 */
async function projects(opt = {}) {
  if (!opt.refresh && CACHE && Date.now() - CACHE.at < TTL) return CACHE;
  const snap = snapshot();
  const white = (snap.common || []).filter(p => p && p.proId);
  const order = new Map(white.map((p, i) => [String(p.proId), i]));
  let live = null, source = 'snapshot', error = null, allTotal = null;
  try {
    const j = await ysapi.ysJson('/invoice/project/list?pageNum=1&pageSize=1000', { method: 'GET', timeout: 30000 });
    const rows = j.rows || (j.data && j.data.rows) || [];
    allTotal = rows.length;
    live = new Map(rows.map(r => [String(r.invoiceProjectId || ''), r]).filter(([k]) => k));
    source = 'yishui';
  } catch (e) {
    error = e.message;
  }
  const items = white.map(p => {
    const r = (live && live.get(String(p.proId))) || null;
    const name = (r && r.proName) || p.proName;
    return {
      proId: String(p.proId),
      proName: String(name || '').trim(),
      proCode: (r && r.proCode) || p.proCode || null,
      deptId: r && r.deptId != null ? String(r.deptId) : (p.deptId == null ? null : String(p.deptId)),
      deptName: ((r && r.deptName) || p.deptName || '').trim() || null,
      company: (r && r.pname) || p.company || null,
      state: r ? (r.state == null ? null : String(r.state)) : null,
      book: bookOfProject(p.proId),
      group: p.group || '常用项目',
      common: true,
      inYishui: !!r,      // false = 白名单里有、易税接口没对上（名字改了或被删），前端会提示
    };
  }).filter(x => x.proId && x.proName);
  items.sort((a, b) => (order.get(a.proId) || 0) - (order.get(b.proId) || 0));
  CACHE = {
    at: Date.now(), items, source, error, allTotal,
    groups: (snap.layouts && snap.layouts.groupOrder) || [],
  };
  return CACHE;
}

async function resolveProject(proId) {
  const id = String(proId || '').trim();
  if (!id) throw err('PARAM_INVALID', '请选择项目名称');
  const list = await projects();
  let hit = list.items.find(x => x.proId === id);
  if (!hit) {
    // 缓存里没有（刚建的项目 / 快照兜底模式下选了别的项目）→ 强制刷一次
    const fresh = await projects({ refresh: true });
    hit = fresh.items.find(x => x.proId === id);
  }
  if (!hit) throw err('NOT_FOUND', `项目不在设置页白名单里（proId=${id}）；要加项目请编辑 config/yishui-projects.json 的 common 数组`);
  if (!hit.deptId) throw err('PARAM_INVALID', `项目「${hit.proName}」没有部门 id，采集到项目会失败`);
  return hit;
}

/**
 * 成本费用科目判定：**先看科目路径一级名**（subjectRole 的角色表），再看科目码。
 * 只按 roleOf 会放进 1004 内部银行存款这类「码是 1 开头、实际是资金」的科目 ——
 * 形式发票的科目候选用错了会直接选到资金科目，所以这里以路径为准。
 */
function isCostSubject(code, pathName) {
  const head = String(pathName || '').split(/[\\/]/)[0].trim();
  // 有路径就以路径一级名为准：不认识的（存放中央银行款项、内部银行存款…）一律不收，
  // 不能退回按科目码猜 —— 1 开头在 roleOfCode 里落到 cost，会把资金科目塞进候选。
  if (head) return subjRole.PATH_ROLE[head] === 'cost';
  return subjRole.roleOfCode(code) === 'cost';
}

/**
 * 科目候选：ncc_ref 里 role=cost 的科目（合同履约成本/管理费用/原材料…），
 * 按科目码去重（四本账簿同一套科目码，名字取第一条）。
 */
function subjects() {
  const rows = all(`SELECT book, code, name, path FROM ncc_ref
    WHERE ref_type='subject' ORDER BY book, code`);
  const seen = new Map();
  for (const r of rows) {
    if (!r.code) continue;
    if (!isCostSubject(r.code, r.path)) continue;
    if (seen.has(r.code)) continue;
    seen.set(r.code, { code: r.code, name: r.name, path: r.path });
  }
  return [...seen.values()].sort((a, b) => String(a.code).localeCompare(String(b.code)));
}

function runJson(cmd, args, timeout = 240000) {
  const stdout = execFileSync(process.execPath, [cmd, ...args], {
    timeout, encoding: 'utf8', cwd: APP_ROOT, maxBuffer: 8 * 1024 * 1024,
  });
  const line = String(stdout).trim().split('\n').filter(Boolean).pop();
  try {
    return JSON.parse(line);
  } catch (e) {
    throw err('YISHUI_MANUAL_FAILED', '脚本没有返回可解析的结果：' + String(stdout).slice(-300));
  }
}

/** 采集到项目（易税 collect/false）+ 回读 */
async function collectToProject(project, ysId, invNo) {
  await ysapi.ysJson('/invoice/invoice/collect/false', {
    method: 'PUT',
    body: {
      hasContract: 0, contractId: null,
      proId: project.proId, deptId: project.deptId,
      params: { Ids: [String(ysId)] },
      billdate: new Date().toISOString().replace('Z', '+0800'),
    },
    timeout: 60000,
  });
  for (let i = 0; i < 3; i++) {
    if (i > 0) await sleep(Math.round(GAP_MS / 2));
    const { rows } = await pool.fetchByInvoiceNo(invNo, project.proId);
    const row = rows.length ? pool.normalizePoolRow(rows[0], null) : null;
    if (row && ['05', '10', '15', '20'].includes(String(row.operateStatus))) return row;
    if (i === 2) return row;
  }
  return null;
}

/**
 * 生成并采集提交（一条龙）
 *
 * @param {object} opt { projectId, amountCents|amountYuan, period, bookNo, subjectCode,
 *                       subjectName?, date?, apply?, operator? }
 */
async function create(opt = {}) {
  const apply = opt.apply === true;
  const project = await resolveProject(opt.projectId);

  const cents = opt.amountCents != null && opt.amountCents !== ''
    ? Math.round(Number(opt.amountCents))
    : Math.round(Number(opt.amountYuan) * 100);
  if (!Number.isFinite(cents) || cents === 0) {
    throw err('PARAM_INVALID', '形式发票金额不能为 0（红字票填负数）');
  }

  const period = String(opt.period || '').trim();
  if (!/^\d{4}-\d{2}$/.test(period)) throw err('PARAM_INVALID', `期间格式不对：${period || '(空)'}，要 2026-11 这种`);

  const bookNo = String(opt.bookNo == null ? '' : opt.bookNo).trim();
  if (!/^\d{1,6}$/.test(bookNo)) throw err('PARAM_INVALID', `凭证号格式不对：${bookNo || '(空)'}，填数字，如 12`);

  const subjectCode = String(opt.subjectCode || '').replace(/\D/g, '');
  if (!subjectCode) throw err('PARAM_INVALID', '请填科目（成本费用类科目码，如 5501070701）');
  const subjRow = all(`SELECT code, name, path FROM ncc_ref WHERE ref_type='subject' AND code=? LIMIT 1`, [subjectCode])[0] || null;
  const subjectName = opt.subjectName || (subjRow && subjRow.name) || null;
  const subjectPath = (subjRow && subjRow.path) || opt.subjectPath || null;

  // 费用类型：易税费用类型树的节点 code 就是科目码，取最长的那个（最末级）
  const picked = await costMap.forSubject(subjectCode);
  if (!picked) {
    throw err('COST_TYPE_UNMAPPED',
      `科目 ${subjectCode} 在易税费用类型树里找不到对应节点，提交会被拒；请换一个末级成本费用科目`);
  }

  const date = String(opt.date || todayLocal()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err('PARAM_INVALID', `开票日期格式不对：${date}`);
  const code = date.replace(/-/g, '');
  const no = formInvoice.nextNo(date, code);
  const amountText = yuan(cents);

  const plan = {
    version: VERSION, apply, project: {
      proId: project.proId, proName: project.proName, deptId: project.deptId,
      company: project.company, book: project.book,
    },
    amountCents: cents, amountText, period, bookNo,
    subject: { code: subjectCode, name: subjectName, path: subjectPath },
    costType: { id: picked.costType, name: picked.name || null, code: picked.code || null, via: picked.via || null },
    invoice: { code, no, date },
  };

  if (!apply) {
    return Object.assign(plan, {
      ok: true,
      message: `预演：将在「${project.proName}」录一张 ${amountText} 元形式发票（票号 ${no}），`
        + `采集到项目后按期间 ${period} / 第 ${bookNo} 号 / 费用类型 ${picked.name || picked.costType} 提交。`,
    });
  }

  // ---- 1) 金额图 ----
  fs.mkdirSync(IMG_DIR, { recursive: true });
  const imgPath = path.join(IMG_DIR, `form_${no}.png`);
  const img = runJson(IMG_TOOL, [`--amount=${amountText}`, `--out=${imgPath}`], 120000);
  if (!img || img.ok !== true) {
    throw err('IMAGE_FAILED', `生成金额图片失败（${amountText} 元）：` + ((img && img.error) || '未知原因'));
  }

  // ---- 2) 易税手工录入（票种 T0）----
  const ys = runJson(YS_TOOL, [
    `--amount=${amountText}`, `--date=${date}`, `--code=${code}`, `--no=${no}`, `--image=${imgPath}`,
  ]);
  if (!ys || ys.ok !== true) {
    throw err('YISHUI_MANUAL_FAILED', `易税录入没成功（${amountText} 元）：` + ((ys && ys.error) || '未知原因'));
  }
  const ysId = ys.invoiceId;
  if (!ysId) throw err('YISHUI_MANUAL_FAILED', '易税没有返回 invoiceId，无法采集');

  const steps = [];
  steps.push({ step: 'manual', ok: true, invoiceId: ysId, reused: !!(ys.steps && ys.steps.existed) });

  // 本地先登记，后面任何一步失败，票都能在发票中心查到（易税侧删不了票，不能只留个 id 在日志里）
  const inv = invRepo.upsertFromOcr({
    invNo: no, invCode: code, invType: 'T0', date,
    total: Number(amountText), tax: 0, sourceType: 'manual',
  });
  invRepo.updateFace(inv.id, { totalCents: cents, date, invCode: code, yishuiId: String(ysId) });
  invRepo.linkFile(inv.id, {
    filePath: path.relative(APP_ROOT, imgPath), mime: 'image/png', source: 'form_invoice',
  });
  try {
    fs.writeFileSync(path.join(IMG_DIR, `form_${no}.json`), JSON.stringify({
      invNo: no, amountCents: cents, date, oaId: null, voucherId: null,
      subjectCode, subjectPath, subjectName, summary: null,
      projectId: project.proId, projectName: project.proName,
      period, bookNo, costType: picked.costType, manual: true, version: VERSION,
    }, null, 1), 'utf8');
  } catch (e) { /* 留档失败不影响主流程 */ }

  const fail = (step, e, extra) => {
    const done = steps.filter(s => s.ok).map(s => s.step).join(' → ');
    const ex = err(e.code || 'YISHUI_MANUAL_FAILED',
      `${step} 失败：${e.message}${done ? `（已完成：${done}；票号 ${no} 已在易税与本地登记，重试前先核对，别重复建票）` : ''}`,
      Object.assign({ invoice: { no, code, date, id: inv.id, yishuiId: String(ysId) }, steps }, extra || {}));
    throw ex;
  };

  // ---- 3) 采集到项目 ----
  await sleep(GAP_MS);
  let row;
  try {
    row = await collectToProject(project, ysId, no);
  } catch (e) {
    fail('采集到项目', e);
  }
  if (!row || !['05', '10', '15', '20'].includes(String(row.operateStatus))) {
    fail('采集到项目', new Error(`回读状态 ${row ? row.operateStatus : '(查不到票)'}，不是已采集`));
  }
  steps.push({ step: 'collect', ok: true, operateStatus: row.operateStatus });

  // ---- 4) 算抵扣额（形式票税额 0，也必须让易税算一次，否则提交会报缺少抵扣额）----
  await sleep(GAP_MS);
  try {
    await ysapi.ysJson('/invoice/invoice4submit/deduction', {
      method: 'POST', body: { selectType: '0', data: [String(ysId)] }, timeout: 60000,
    });
    steps.push({ step: 'deduction', ok: true });
  } catch (e) {
    fail('算抵扣额', e);
  }

  // ---- 5) 提交（bookKeep：期间 + 凭证号 + 费用类型）----
  await sleep(GAP_MS);
  const body = {
    bookPeriod: period,
    costType: String(picked.costType),
    bookNo,
    bookNum: 1,
    params: { Ids: [String(ysId)] },
  };
  plan.bookKeep = body;
  try {
    await ysapi.ysJson('/invoice/invoice4submit/bookKeep', { method: 'POST', body, timeout: 60000 });
  } catch (e) {
    fail('提交（bookKeep）', e);
  }

  // ---- 6) 回读校验：期间 / 号 / 费用类型，三样都得对 ----
  await sleep(Math.round(GAP_MS / 2));
  const { rows } = await pool.fetchByInvoiceNo(no, project.proId);
  const back = rows.length ? pool.normalizePoolRow(rows[0], null) : null;
  if (!back) fail('回读', new Error('提交后按票号查不到这张票'));
  const bad = [];
  if (String(back.bookPeriod || '') !== period) bad.push(`期间回读 ${back.bookPeriod || '(空)'}（应为 ${period}）`);
  if (String(back.bookNo || '').trim() !== bookNo) bad.push(`凭证号回读 ${back.bookNo || '(空)'}（应为 ${bookNo}）`);
  if (back.costType && String(back.costType) !== String(picked.costType)) {
    bad.push(`费用类型回读 ${back.costTypeName || back.costType}（应为 ${picked.name || picked.costType}）`);
  }
  if (bad.length) {
    throw err('YISHUI_MANUAL_FAILED', `提交返回成功但回读不一致：${bad.join('；')}。票号 ${no}，去易税核对后再动`,
      { invoice: { no, code, date, id: inv.id, yishuiId: String(ysId) }, steps });
  }
  steps.push({ step: 'submit', ok: true, operateStatus: back.operateStatus });

  // ---- 7) 落本地：票面 + 易税明细行（book 为 null 表示工作台不跑的电力/490MW 主体）----
  invRepo.applyPoolRow(back);
  invRepo.upsertYishuiInvoiceFromPool(back);
  invRepo.upsertYishuiLines([{
    invNo: no, proId: project.proId, proName: project.proName, keepNo: null,
    book: project.book || null, bookPeriod: period, bookNo,
    amountTax: back.total, noTax: back.noTax, tax: back.tax, deduction: back.deductionCents,
    operateStatus: back.operateStatus, billingDate: date, seller: back.seller, commodity: null,
    invType: back.invType || 'T0', costType: picked.costType, costTypeName: picked.name || null,
  }]);

  audit.logOperation({
    operationType: 'form_invoice_manual', objectType: 'invoice', objectId: String(inv.id),
    before: null,
    after: {
      invNo: no, invoiceCode: code, amountCents: cents, period, bookNo,
      project: { proId: project.proId, proName: project.proName },
      subjectCode, costType: picked.costType, ysInvoiceId: String(ysId), steps: steps.map(s => s.step),
    },
    operator: opt.operator || 'web',
  });

  return Object.assign(plan, {
    ok: true,
    invoiceId: inv.id,
    yishuiId: String(ysId),
    operateStatus: back.operateStatus,
    costTypeActual: back.costType || null,
    costTypeNameActual: back.costTypeName || null,
    image: path.relative(APP_ROOT, imgPath),
    steps,
    message: `已在「${project.proName}」生成 ${amountText} 元形式发票（票号 ${no}），`
      + `采集到项目、算好抵扣额（0）并提交：期间 ${period} / 第 ${bookNo} 号 / ${picked.name || picked.costType}`,
  });
}

module.exports = { VERSION, projects, resolveProject, subjects, create };
