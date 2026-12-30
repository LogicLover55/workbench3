'use strict';
/**
 * reimb.mark —— 报销汇总板块四类打卡（已发起/本期无单/撤销）。
 * 等价移植：legacy/v2_workbench2/backend/services/reimbSummaryService.js#mark。
 *
 * 口径发现（已记入调研报告，供用户核实——不是技术细节，是存储介质层面的事实）：
 *   2.1 这个接口的真实落地从来不是 SQLite 表，而是 JSON 文件 data/reimb_summary_log.json
 *   （服务文件原注释："打卡记录落 data/reimb_summary_log.json……不建表：这是人工确认记录，
 *   跟业务数据无关，换库/备份 SQL 时不该被卷进去"）。本次任务背景把 17 个候选接口定性为
 *   "只改 3.0 自己的 SQLite 业务表"，reimb.mark 并不是 SQLite 写——但它确实是纯本地写
 *   （不连 NCC/易税/OA），与"本地写入、不碰外部系统"的精神一致，只是介质不同。
 *   按此判断继续实现（技术细节内自行处理），但在报告里单独列出，不要被误读成"写库"。
 *
 * 文件路径：3.0 的快照数据目录 app/data/v21_snapshot/ ——GET /api/reimb/summary 读的正是这个目录下的
 * reimb_summary_log.json。为了让这次写入对现有只读查询立即可见（而不是写到一个没人读的新文件），
 * 这里沿用同一个文件路径。该目录名叫"snapshot"，字面上暗示只读——但 2.1 已彻底停机，没有
 * 任何刷新脚本会再重新生成这份快照，本次新增的风险等同于 2.1 自己原有的风险（不是本次引入的）。
 * 此设计决定在报告里单列，供用户确认是否要换一个更名副其实的路径。
 */
const fs = require('fs');
const path = require('path');
const { now, logOperation, withWriteTx, err } = require('./_core');

const ROOT3 = path.resolve(__dirname, '..', '..');
const LOG_FILE = path.join(ROOT3, 'data', 'v21_snapshot', 'reimb_summary_log.json');
const RULE_FILE = path.join(ROOT3, 'config', 'rules', 'reimb-summary.json');

function rules() { return JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')); }

function readLog() {
  try { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeLog(obj) {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  fs.writeFileSync(LOG_FILE, JSON.stringify(obj, null, 1), 'utf8');
}

function pad(n) { return String(n).padStart(2, '0'); }
function windowOf(year, month, w) {
  const lastDay = new Date(year, month, 0).getDate();
  const from = Math.min(w.from, lastDay);
  const to = Math.min(w.to, lastDay);
  return { key: `${year}-${pad(month)}|${w.key}`, month: `${year}-${pad(month)}`, label: w.label,
    from: `${year}-${pad(month)}-${pad(from)}`, to: `${year}-${pad(month)}-${pad(to)}` };
}
/**
 * 当前所处（或最近一个）汇总窗口的 cycleKey —— 2026-12-14 新增。
 *
 * 为什么需要：2.1 的页面有周期选择器，cycleKey 由前端传；3.0 的「一键四类」确认框
 * 只有项目/排除单据两个字段，从不传 cycleKey → reimb_summary.start() 里
 * `if (reallyApply && r.ok && opt.cycleKey)` 恒为假 → 打卡永不执行 →
 * data/v21_snapshot/reimb_summary_log.json 一直没有当月记录 → 页面「本轮汇总」
 * 发起完仍显示「本轮未发起」（用户反馈：发起后什么提示都没有）。
 *
 * 口径（与 cfg.windows 一致，窗口可跨月末时由 windowOf 夹到实际天数）：
 *   当天在某个窗口内     → 当月该窗口；
 *   在两个窗口之间       → 最近的**上一个**窗口（收尾补发，不该算到下个周期）；
 *   早于当月第一个窗口   → 上月最后一个窗口。
 */
function currentCycleKey(cfg, d) {
  const dt = d instanceof Date ? d : new Date();
  const y = dt.getFullYear(); const m = dt.getMonth() + 1; const day = dt.getDate();
  const ws = (cfg && cfg.windows ? cfg.windows : []).slice().sort((a, b) => a.from - b.from);
  if (!ws.length) return null;
  const hit = ws.find(w => day >= w.from && day <= w.to);
  if (hit) return windowOf(y, m, hit).key;
  const prev = ws.filter(w => w.to < day).pop();
  if (prev) return windowOf(y, m, prev).key;
  return windowOf(m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1, ws[ws.length - 1]).key;
}

/**
 * 2026-12-14：打卡记录按「项目 | 类别」存（dept 为空时沿用旧键 = 纯类别）。
 *
 * 为什么必须带项目：打卡原来只有一个维度，一轮里多个项目共用一个键 ——
 * 松岭发完零星，梅园再发时零星会被判「本轮已发起」直接跳过（今天 15:07 就真踩了：
 * 我补录的松岭记录把梅园的零星/招待顶掉了，job 里 skipped:2）。汇总单本来就是按项目建的，
 * 打卡也必须按项目记，否则「发了哪个项目的哪一类」这个事实根本存不下来。
 */
function recKeyOf(dept, catKey) {
  return dept ? `${dept}|${catKey}` : catKey;
}

/**
 * @param {string} [dept] 项目（部门）。传了就只认「该项目 | 类别」的打卡；
 *   不传则只认旧格式（纯类别），不再回落 —— 避免一个项目的打卡被另一项目读走。
 */
function cycleStatus(cfg, cycle, log, dept) {
  const rec = (log.cycles || {})[cycle.key] || {};
  const items = (cfg.categories || []).map(c => {
    const hit = rec[recKeyOf(dept, c.key)] || null;
    return { key: c.key, name: c.name, done: !!(hit && hit.state === 'done'),
      skipped: !!(hit && hit.state === 'skipped'), at: hit ? hit.at : null, by: hit ? hit.by : null,
      note: hit ? (hit.note || null) : null, dept: dept || null };
  });
  return { cycle, dept: dept || null, items, doneCount: items.filter(x => x.done).length,
    skippedCount: items.filter(x => x.skipped).length, total: items.length,
    complete: items.every(x => x.done || x.skipped) };
}

/**
 * 今天处在/临近哪个窗口（复刻 2.1 reimbSummaryService#currentCycle 口径，纯函数）。
 * 与 currentCycleKey 的区别：这个带 daysLeft / next，供页面显示「还剩 N 天 / 下一轮」。
 */
function currentCycle(cfg, today) {
  const t = String(today || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const y = Number(t.slice(0, 4)); const m = Number(t.slice(5, 7));
  const list = [];
  for (let k = -1; k <= 1; k++) {
    const d = new Date(y, m - 1 + k, 1);
    for (const w of (cfg.windows || [])) list.push(windowOf(d.getFullYear(), d.getMonth() + 1, w));
  }
  list.sort((a, b) => a.from.localeCompare(b.from));
  const span = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
  const inOne = list.find(w => t >= w.from && t <= w.to);
  if (inOne) {
    const idx = list.indexOf(inOne);
    const next = list[idx + 1] || null;
    return { state: 'open', cycle: inOne, dayIndex: span(inOne.from, t) + 1,
      daysLeft: span(t, inOne.to), next, daysToNext: next ? span(t, next.from) : null };
  }
  const next = list.find(w => w.from > t) || null;
  const prev = [...list].reverse().find(w => w.to < t) || null;
  return { state: next ? 'upcoming' : 'unknown', cycle: next || prev, prev,
    dayIndex: null, daysLeft: null, next, daysToNext: next ? span(t, next.from) : null };
}

/** 打卡：state='done' 已发起 / 'skipped' 本期无单 / null 撤销。body.apply 控制是否真正写文件 */
function mark({ body }) {
  const opt = body || {};
  const cfg = rules();
  const cycleKey = String(opt.cycleKey || '').trim();
  const catKey = String(opt.category || '').trim();
  const hasState = Object.prototype.hasOwnProperty.call(opt, 'state');
  const state = hasState ? (opt.state == null || opt.state === '' ? null : String(opt.state))
    : (opt.done === false ? null : 'done');
  const cat = (cfg.categories || []).find(c => c.key === catKey || c.name === catKey);
  if (!cat) throw err('PARAM_INVALID', `未知的汇总类别：${catKey}`);
  if (!cycleKey) throw err('PARAM_INVALID', '缺少 cycleKey');
  if (state && !['done', 'skipped'].includes(state)) throw err('PARAM_INVALID', `state 只能是 done / skipped / null，收到 ${state}`);
  const apply = opt.apply === true;

  // 2026-12-14：打卡按项目隔离（dept 可空 = 旧全局口径，仅保留给历史记录/撤销用）
  const dept = String(opt.dept || '').trim();
  const rk = recKeyOf(dept, cat.key);
  const log = readLog();
  log.cycles = log.cycles || {};
  const rec = log.cycles[cycleKey] || {};
  const before = rec[rk] || null;
  const after = state ? { state, at: now(), by: opt.operator || 'web',
    note: opt.note ? String(opt.note).slice(0, 200) : null, dept: dept || null } : null;

  const [month, wkey] = cycleKey.split('|');
  const w = (cfg.windows || []).find(x => x.key === wkey);
  const cycle = w ? windowOf(Number(month.slice(0, 4)), Number(month.slice(5, 7)), w) : { key: cycleKey, label: wkey };

  const preview = { apply, cycleKey, cycle, dept: dept || null, category: cat.key, before, after };
  if (!apply) return preview;

  const newRec = { ...rec };
  if (!after) delete newRec[rk]; else newRec[rk] = after;
  const newLog = { ...log, cycles: { ...log.cycles, [cycleKey]: newRec } };
  if (!Object.keys(newRec).length) delete newLog.cycles[cycleKey];
  writeLog(newLog);

  // 审计仍落 operation_log（SQLite），与 2.1 完全一致——打卡记录本身在 JSON 文件，但审计痕迹落库。
  withWriteTx((db) => {
    logOperation(db, {
      operationType: state ? 'reimb_summary_mark' : 'reimb_summary_unmark',
      objectType: 'reimb_summary', objectId: dept ? `${cycleKey}|${dept}|${cat.key}` : `${cycleKey}|${cat.key}`,
      before, after, operator: opt.operator || 'web',
    });
  });

  preview.status = cycleStatus(cfg, cycle, newLog, dept);
  return preview;
}

/**
 * reimb.todoMark —— OA「我的待办」报销流程人工标记（已汇总/未汇总/不在范围/撤销）。
 * 等价移植：legacy/v2_workbench2/backend/services/oaTodoReimbService.js#setMark。
 *
 * 同 reimb.mark 一样是纯本地 JSON 写（data/v21_snapshot/reimb_todo_marks.json，
 * 3.0 原生服务 app/queries/services/oaTodoReimbService.js 读的正是这份文件），不碰 SQLite 业务表，也不连 OA。
 *
 * 口径差异（记入报告，供用户核实——不是技术细节分支，是"要不要补 apply 预演"的口径问题）：
 *   2.1 这个接口本身没有 apply/dry-run 概念——controllers/reimb.js#todoMark 直接
 *   `return todoSvc.setMark(ctx.body)`，一步到位写文件，不预演。本模块照抄这个行为
 *   （不额外加 apply 门槛）：这是一次轻量的人工打标记操作，预演的价值远低于 reimb.mark
 *   那种"涉及月份/类别窗口状态机"的打卡，没有必要为了统一范式而改变 2.1 的实际交互方式。
 */
const TODO_MARK_FILE = path.join(ROOT3, 'data', 'v21_snapshot', 'reimb_todo_marks.json');
const TODO_STATES = { summed: '已汇总', unsummed: '未汇总', ignore: '不在范围' };

function readTodoMarks() {
  try { return JSON.parse(fs.readFileSync(TODO_MARK_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeTodoMarks(obj) {
  fs.mkdirSync(path.dirname(TODO_MARK_FILE), { recursive: true });
  fs.writeFileSync(TODO_MARK_FILE, JSON.stringify(obj, null, 1), 'utf8');
}

function todoMark({ body }) {
  const b = body || {};
  const fdId = String(b.fdId || '').trim();
  if (!fdId) throw err('BAD_REQUEST', '缺 fdId');
  const state = b.state == null ? null : String(b.state);
  if (state && !TODO_STATES[state]) throw err('BAD_REQUEST', 'state 只能是 summed / unsummed / ignore');

  const log = readTodoMarks();
  log.marks = log.marks || {};
  const before = log.marks[fdId] || null;
  if (!state) delete log.marks[fdId];
  else log.marks[fdId] = { state, note: b.note ? String(b.note).slice(0, 200) : null, at: new Date().toISOString(), by: b.operator || 'web' };
  writeTodoMarks(log);

  withWriteTx((db) => {
    logOperation(db, {
      operationType: state ? 'reimb_todo_mark' : 'reimb_todo_unmark',
      objectType: 'reimb_todo', objectId: fdId,
      before, after: state ? log.marks[fdId] : null,
      operator: b.operator || 'web',
    });
  });

  return { ok: true, fdId, state: state || null, marks: log.marks[fdId] || null };
}

module.exports = { mark, todoMark, currentCycleKey, currentCycle, cycleStatus, _internal: { readLog, writeLog, LOG_FILE, readTodoMarks, writeTodoMarks, TODO_MARK_FILE, windowOf, cycleStatus, recKeyOf } };
