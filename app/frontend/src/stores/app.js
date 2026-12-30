// 全局状态：健康、文案字典、项目/期间、搜索、同步新鲜度、侧栏待办角标、提示
import { reactive, computed } from '../vue.js';
import { api } from '../api/endpoints.js';
import { setAvailable } from '../api/http.js';
import { writeState } from '../lib/guard.js';
import { resolveLabel, rowFlags } from '../lib/labels.js';
import { isStale, hoursSince } from '../lib/format.js';
import { pick, findArray } from '../lib/pick.js';
import { defaultPeriod, PERIOD_RE } from '../lib/period.js';

const LS = (() => { try { return window.localStorage; } catch (e) { return null; } })();
const SS = (() => { try { return window.sessionStorage; } catch (e) { return null; } })();
/** 期间（P4 二次修订 11-26 11:45：期间选择器移到各模块内部，按模块独立保存）：
 *   本次会话内用户在某模块选过才沿用（sessionStorage wb3.period.<模块>，刷新保留）；没选过的模块一律默认当月（Asia/Shanghai，账簿范围内最近期） */
const PERIOD_SS = 'wb3.period.';
const ssPeriods = () => {
  const out = {};
  try { if (SS) for (let i = 0; i < SS.length; i++) { const k = SS.key(i); if (k && k.startsWith(PERIOD_SS)) { const v = SS.getItem(k); if (v === '' || PERIOD_RE.test(v || '')) out[k.slice(PERIOD_SS.length)] = v; } } } catch (e) { /* 存储不可用时忽略 */ }
  return out;
};
const lsGet = k => { try { return (LS && LS.getItem(k)) || ''; } catch (e) { return ''; } };
const lsSet = (k, v) => { try { if (LS) LS.setItem(k, v); } catch (e) { /* 存储不可用时忽略 */ } };

export const storage = LS;

export const app = reactive({
  booted: false,
  health: null,
  labels: null,
  bootError: null,
  projects: [],
  book: lsGet('wb3.book'),
  /** 各模块自己的期间（只有用户在该模块选过才有值，'' = 全部期间）；没选过的模块取 defaultPeriodNow() */
  periods: Object.assign(Object.create(null), ssPeriods()),
  periodInfo: null,
  search: '',
  lastSyncAt: null,
  badges: {},
  toasts: [],
  /** 2026-12-21：通知归集（右下角 toast 历史，本地持久化，顶栏通知中心用） */
  notices: [],
  notReady: {},
  density: lsGet('wb3.density') === 'compact' ? 'compact' : 'comfortable',
  palette: false,
  /** 同步完成后 +1：当前页签的 TabPane 监听它重建一次，把页面数据刷成刚落库的版本（2026-12-11） */
  reloadSeq: 0,
  /** 最近一次定时任务失败/告警（scheduler 写 job_alerts.json → /api/v3/job-alerts），侧栏红字用；
   *  2026-12-28：只含「侧栏/横幅」通道的提醒，channel='notice' 的（凭证预演）走通知中心，不在这里 */
  jobAlert: null,
  /** 2026-12-14：近 24h 全部提醒（新在前），顶部常驻横幅用；未「知道了」的一直显示；
   *  2026-12-28：同上，已剔除走通知中心的提醒（见 ingestJobAlerts） */
  jobAlerts: [],
  /** 2026-12-14：各源最后成功同步时间（/api/jobs freshness），顶部新鲜度条用 */
  freshness: [],
  /** 2026-12-20（阶段 0）：数据源三灯 + 最近一次每日同步结论 + 悬挂写入条数（/api/v3/sources/health） */
  sourceHealth: null,
  /** 2026-12-20（阶段 6）：错误提示「怎么处理」词典（/api/meta/fix-hints） */
  fixHints: {},
  endpoints: null,
});

/** 同步完成 → 通知当前页签重建（不重建其它页签，避免丢它们的筛选与滚动） */
export function bumpReload() { app.reloadSeq += 1; }

/** 紧凑/舒适两档密度（本地保存，主题按 html[data-density] 取变量） */
export function setDensity(d) {
  app.density = d === 'compact' ? 'compact' : 'comfortable';
  lsSet('wb3.density', app.density);
  try { document.documentElement.dataset.density = app.density; } catch (e) { /* 非浏览器环境 */ }
}

/** 并行期写权（默认只读） */
export const writeInfo = computed(() => writeState(app.labels, app.health));
export const staleHours = computed(() => (app.labels && app.labels.ui && app.labels.ui.staleHours) || 12);
export const isDataStale = computed(() => isStale(app.lastSyncAt, staleHours.value));
export const syncAgeHours = computed(() => hoursSince(app.lastSyncAt));
export const tolerance = computed(() => (app.labels && app.labels.ui && Number.isInteger(app.labels.ui.toleranceCents)) ? app.labels.ui.toleranceCents : 0);

export const label = (kind, code) => resolveLabel(app.labels, kind, code);
export const flagsOf = row => rowFlags(row, app.labels);

export function setBook(k) { const changed = (k || '') !== app.book; app.book = k || ''; lsSet('wb3.book', app.book); if (changed && app.booted) loadPeriods(); }
/** 默认期间：当月（Asia/Shanghai）；账簿有期间范围时取范围内最近期（/api/v3/periods#default）——规则不变，只是不再是全局状态 */
export function defaultPeriodNow() {
  const i = app.periodInfo;
  return (i && i.default) || defaultPeriod(i ? i.range : null);
}
/** 某模块当前期间：该模块本次会话选过则用所选，否则默认当月 */
export function modulePeriod(key) {
  return key in app.periods ? app.periods[key] : defaultPeriodNow();   // 用 in（响应式 has 追踪），新选的模块也能触发重算
}
export const periodChosen = key => key in app.periods;
/** 用户在某模块选择期间（'' = 全部期间）；按模块独立、只存本次会话 */
export function setModulePeriod(key, p) {
  const v = p && PERIOD_RE.test(p) ? p : '';
  app.periods[key] = v;
  try { if (SS) SS.setItem(PERIOD_SS + key, v); } catch (e) { /* 存储不可用时忽略 */ }
}
/** 账簿期间范围（/api/v3/periods）；未选过期间的模块随之按范围内最近期取默认 */
export async function loadPeriods() {
  const r = await settle(api.v3.periods({ book: app.book }));
  app.periodInfo = r.ok ? r.v : null;
}

/* ── 2026-12-03 P9 §2.4：跨页签的"操作执行中"登记 ──
 * 起因：批次「执行写入 OA」是一次同步长请求（网关同步 await：写前回读 → 发送 → 回读校验，
 * 逐条串行）。请求期间用户完全可以切到别的页签看别的项目，甚至关掉这个页签——但界面上
 * 没有任何地方能看出"刚才那个批次还在跑"。这里把正在执行的长操作登记到全局，由外壳组件
 * 统一显示，完成时的结果提示照旧走 toast（它是全局的，页签关了也会弹）。
 * 刻意只做"登记 + 展示"，不改执行方式（执行链在 backend/gateway，属外部写范围）。
 */
export const liveTasks = reactive({ running: [] });
let taskSeq = 0;
export function beginTask({ key, label, startedAt }) {
  const id = key || ('t' + (++taskSeq));
  liveTasks.running = liveTasks.running.filter(t => t.key !== id).concat([{ key: id, label: String(label || '操作'), startedAt: startedAt || Date.now() }]);
  return id;
}
export function endTask(key) { liveTasks.running = liveTasks.running.filter(t => t.key !== key); }
/**
 * 2026-12-14：长任务进度改文案（外壳横幅已按秒数刷新，这里只换 label）。
 * 用于「一键发起四类」这类 5–8 分钟、需要看到跑到第几类的活 ——
 * 原来进度只写在确认框一行灰字里，面板一关就彻底静默（用户反馈「什么提示都没有」）。
 * 找不到 key 时静默返回：任务可能已结束，不是错误。
 */
export function updateTask(key, label) {
  if (label == null) return;
  const t = (liveTasks.running || []).find(x => x.key === key);
  if (t) t.label = String(label);
}
export function taskSeconds(t, now) { return Math.max(0, Math.round(((now || Date.now()) - (t.startedAt || Date.now())) / 1000)); }

let toastSeq = 0;
const NOTICES_KEY = 'wb3.notices';
const NOTICE_MAX = 100;
function stampNow(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function persistNotices() { lsSet(NOTICES_KEY, JSON.stringify(app.notices)); }
/** 异常级别：报错自动进通知中心（其余级别只有显式登记才进） */
const NOTICE_AUTO_TONES = { danger: true, error: true };
/**
 * 2026-12-25 收口（用户：通知中心不要什么信息都塞）：
 *   ① 异常（tone = danger/error）自动收进通知历史；
 *   ② 后台/长任务/批次/同步等「事后要回查的重要结果」走 notify() 显式登记；
 *   ③ 普通成功回执（ok）、提示（info）、表单校验/前置提醒（warn）只弹 toast，不进通知中心；
 *   ④ { notice: false } 强制排除（通知中心自身动作的反馈）。
 */
export function shouldNotice(tone, opts) {
  if (opts && opts.notice === false) return false;
  if (opts && opts.notice === true) return true;
  return !!NOTICE_AUTO_TONES[String(tone || '')];
}
/** 启动时恢复通知历史（只认新口径该留的：异常 + 显式登记；旧的 ok/info/warn 混入项一并滤掉） */
function loadNotices() {
  try {
    const arr = JSON.parse(lsGet(NOTICES_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter(n => n && n.text && shouldNotice(n.tone, n)).slice(0, NOTICE_MAX) : [];
  } catch (e) { return []; }
}
app.notices = loadNotices();
let noticeSeq = 0;
/** 重要结果显式进通知中心（后台/长任务/批次/同步等，事后要回查的结论） */
export function notify(text, tone = 'ok', ms = 6000) {
  return toast(text, tone, ms, { notice: true });
}
export function toast(text, tone = 'info', ms = 5000, opts) {
  const id = ++toastSeq;
  const msg = String(text || '');
  app.toasts.push({ id, text: msg, tone });
  // 只收异常 + 显式登记的重要结果（新在前），刷新后仍可回查
  if (shouldNotice(tone, opts)) {
    app.notices.unshift({ id: `n${Date.now().toString(36)}_${++noticeSeq}`, text: msg, tone, at: stampNow(), read: false });
    if (app.notices.length > NOTICE_MAX) app.notices.splice(NOTICE_MAX);
    persistNotices();
  }
  if (ms > 0 && typeof setTimeout !== 'undefined') setTimeout(() => dismissToast(id), ms);
  return id;
}
export function dismissToast(id) {
  const i = app.toasts.findIndex(t => t.id === id);
  if (i >= 0) app.toasts.splice(i, 1);
}
export function markNoticeRead(id) {
  const n = app.notices.find(x => x.id === id);
  if (n && !n.read) { n.read = true; persistNotices(); }
}
export function markAllNoticesRead() {
  let changed = false;
  for (const n of app.notices) if (!n.read) { n.read = true; changed = true; }
  if (changed) persistNotices();
}
export function clearNotices() {
  app.notices.splice(0, app.notices.length);
  persistNotices();
}

/* ── 2026-12-28：定时任务提醒分流 ──
 * 用户要求：凭证预演（voucher_precheck）的结果进「通知中心」，不再显示在侧栏「立即同步」上方。
 * 口径：
 *   ① 后端 job_alerts 条目带 channel:'notice' 的（目前是凭证预演）→ 只进 app.notices；
 *      兼容 2026-12-28 之前落盘的旧条目（无 channel 字段，按 jobKey 识别）。
 *   ② 其余提醒保持原样：侧栏红字（app.jobAlert）+ 顶部常驻横幅（app.jobAlerts / pendingAlerts）。
 *   ③ 按提醒 id 去重并本地记住（wb3.noticeAlertIds）：轮询/刷新不重复入通知；
 *      结论变化 → 后端换新 id → 重新入一条；用户清空通知中心后旧提醒也不会被再次塞回来。
 */
const ALERT_IDS_KEY = 'wb3.noticeAlertIds';
const ALERT_IDS_MAX = 200;
let alertIds = (() => {
  try { const a = JSON.parse(lsGet(ALERT_IDS_KEY) || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch (e) { return []; }
})();
function rememberAlertId(id) {
  alertIds.push(id);
  if (alertIds.length > ALERT_IDS_MAX) alertIds = alertIds.slice(-ALERT_IDS_MAX);
  lsSet(ALERT_IDS_KEY, JSON.stringify(alertIds));
}
/** 提醒级别文案（侧栏与通知中心共用） */
export const ALERT_LEVEL_TEXT = { error: '失败', warn: '需关注', info: '有跳过项' };
const ALERT_TONE = { error: 'danger', warn: 'warn', info: 'info' };
const alertKey = a => String((a && (a.id || `${a.jobKey || a.label || ''}|${a.at || ''}`)) || '');
/** 这条提醒是否走通知中心通道（不再占侧栏「立即同步」上方红字与顶部常驻横幅） */
export function isNoticeAlert(a) {
  return !!(a && (a.channel === 'notice' || a.jobKey === 'voucher_precheck'));
}
/** 通知中心正文：`凭证预演 失败：可生成 35 张，…`（后端 message 已带「凭证预演：」前缀时去重） */
export function alertNoticeText(a) {
  const label = String((a && (a.label || a.jobKey)) || '定时任务');
  const lv = ALERT_LEVEL_TEXT[(a && a.level) || 'warn'] || ALERT_LEVEL_TEXT.warn;
  const raw = String((a && a.message) || '').replace(/\s+/g, ' ').trim();
  const body = (raw.startsWith(`${label}：`) || raw.startsWith(`${label}:`)) ? raw.slice(label.length + 1).trim() : raw;
  return `${label} ${lv}${body ? `：${body}` : ''}`;
}
/** 收下 /api/v3/job-alerts 的 items：notice 通道入通知中心，其余写回 jobAlerts/jobAlert 供侧栏与横幅使用 */
export function ingestJobAlerts(items) {
  const all = Array.isArray(items) ? items : [];
  const bar = [];
  let added = false;
  for (const a of all) {
    if (!isNoticeAlert(a)) { bar.push(a); continue; }
    const id = alertKey(a);
    if (!id || alertIds.includes(id)) continue;
    rememberAlertId(id);
    const at = String((a && a.at) || stampNow()).replace('T', ' ').slice(0, 19);
    app.notices.unshift({
      id: `a${Date.now().toString(36)}_${++noticeSeq}`,
      alertId: id,
      text: alertNoticeText(a),
      tone: ALERT_TONE[(a && a.level) || 'warn'] || 'warn',
      at,
      read: false,
      notice: true,   // 提醒类通知显式标记，重载时 shouldNotice 不会按 warn/info 滤掉
    });
    added = true;
  }
  if (added) {
    if (app.notices.length > NOTICE_MAX) app.notices.splice(NOTICE_MAX);
    persistNotices();
  }
  app.jobAlerts = bar;
  app.jobAlert = bar[0] || null;
  return bar;
}

/** 错误 → 给人看的一句话（不含任何状态文案） */
export function friendlyError(e) {
  if (!e) return '';
  switch (e.kind) {
    case 'network': return e.message;
    case 'auth': return '本机令牌无效或缺失，请刷新页面重新获取';
    case 'readonly':
      // 2026-12-03：服务端 403 已带具体原因（如"3.0 未接入该动作：拉 NCC 余额刷新看板"），
      // 原实现用 hint 覆盖掉，用户只看到"写权限未启用"而不知道真实卡点。优先显示服务端原因。
      return e.message || writeInfo.value.hint || '写操作暂不可用';
    case 'blocked_local': return writeInfo.value.hint || e.message || '写操作暂不可用';
    // 2026-12-16：后端 404（如「单据不存在」）也归为 not_ready，不能再一律说成「接口未就绪」；
    //   仅前端白名单拦截（message='接口未就绪'）沿用该文案，其余显示服务端给的具体原因。
    case 'not_ready': return (e.message && e.message !== '接口未就绪') ? e.message : '该功能暂不可用（服务尚未提供）';
    case 'server': return '服务出错：' + e.message;
    case 'forbidden': return '无权访问：' + e.message;
    default: return e.message || String(e);
  }
}

export function markNotReady(e) {
  if (e && e.kind === 'not_ready' && e.path) app.notReady[e.path] = true;
}

async function settle(p) { try { return { ok: true, v: await p }; } catch (e) { markNotReady(e); return { ok: false, e }; } }

export async function boot() {
  setDensity(app.density);
  const ep = await settle(api.meta.endpoints());
  if (ep.ok && ep.v && Array.isArray(ep.v.items)) { app.endpoints = ep.v.items; setAvailable(ep.v.items); }
  const [h, l, p] = await Promise.all([settle(api.meta.health()), settle(api.meta.labels()), settle(api.meta.projects())]);
  if (h.ok) app.health = h.v;
  if (l.ok) app.labels = l.v; else app.bootError = l.e;
  // 2026-12-20 阶段 6：错误提示词典（失败不影响启动，缺词典时错误块只显示原报错文字）
  try {
    const fh = await settle(api.meta.fixHints());
    if (fh.ok && fh.v && fh.v.hints) app.fixHints = fh.v.hints;
  } catch (e) { /* 忽略：词典缺失不阻断启动 */ }
  if (p.ok) {
    app.projects = findArray(p.v);
    const keys = app.projects.map(x => x.key);
    if (!app.book || !keys.includes(app.book)) setBook((p.v && p.v.defaultKey) || keys[0] || '');
  }
  try { if (LS) LS.removeItem('wb3.period'); if (SS) SS.removeItem('wb3.period'); } catch (e) { /* 旧版本的全局期间（localStorage / 会话级）不再使用：二次修订后按模块保存 */ }
  await loadPeriods();
  app.booted = true;
  refreshSummary();
}

/** 侧栏角标与数据新鲜度（取自 /api/workbench/summary，不可用时退到 /api/jobs）
 *   侧栏不属于任何模块：按默认期间（当月）统计；异常中心没有期间概念，异常角标按全部期间（与异常中心原因卡片一致） */
export async function refreshSummary() {
  // 2026-12-14：各源新鲜度与提醒并行取（均只读，不写库）
  const jobsP = settle(api.sync.jobs());
  // 2026-12-20（阶段 0）：三灯 / 最近一次每日同步结论 / 悬挂写入条数（只读）
  const shP = settle(api.v3.sourcesHealth());
  // 2026-12-11：定时任务失败提醒（最近 24h）——与角标同一次刷新里取；
  // 2026-12-28：notice 通道的（凭证预演）入通知中心，其余留给侧栏/横幅
  const al = await settle(api.v3.jobAlerts(24));
  if (al.ok && al.v) ingestJobAlerts(Array.isArray(al.v.items) ? al.v.items : []);
  const jv = await jobsP;
  if (jv.ok && jv.v && Array.isArray(jv.v.freshness)) app.freshness = jv.v.freshness;
  const sh = await shP;
  if (sh.ok && sh.v) app.sourceHealth = sh.v;
  const s = await settle(api.workbench.summary({ book: app.book, period: defaultPeriodNow() }));
  if (s.ok && s.v) {
    const c = s.v.counts || {};
    const n = (...ks) => ks.reduce((a, k) => a + (Number(c[k]) || 0), 0);
    app.badges = {
      oa: Number(c.pending) || 0,
      exceptions: n('exceptions.open', 'exceptions.handling'),   // 未决 = open + handling（2026-12-07 统一为异常记录条数）
      invoices: n('waitingInvoice', 'waitingCollection', 'waitingDeduction'),
      vouchers: n('waitingVoucher', 'waitingNccEntry', 'waitingWriteback'),
    };
    // 2026-12-07：角标与异常中心「按原因」「逐条明细」统一为**异常记录条数**（/api/v3/reasons 的 total 就是它）
    const rs = await settle(api.v3.reasons({ book: app.book, period: null }));
    if (rs.ok && rs.v) app.badges = { ...app.badges, exceptions: Number(rs.v.total) || 0 };
    // 11-26 13:38：OA 流程 / 发票中心不再按期间，角标改按全部期间统计（与模块内数据一致）
    const sa = await settle(api.workbench.summary({ book: app.book, period: null }));
    if (sa.ok && sa.v) { const ca = sa.v.counts || {}; const na = (...ks) => ks.reduce((x, k) => x + (Number(ca[k]) || 0), 0); app.badges = { ...app.badges, oa: Number(ca.pending) || 0, invoices: na('waitingInvoice', 'waitingCollection', 'waitingDeduction') }; }
    const at = pick(s.v, 'sync.lastAt', 'sync.lastOkAt', 'lastSyncAt');
    if (at) { app.lastSyncAt = at; return; }
  }
  const j = jv;
  if (j.ok && j.v && Array.isArray(j.v.freshness)) {
    const ts = j.v.freshness.map(f => f.lastOkAt).filter(Boolean).sort();
    app.lastSyncAt = ts.length ? ts[ts.length - 1] : null;
  }
}
