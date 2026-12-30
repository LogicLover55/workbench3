// 纯函数：多页签状态（参考 2.0 shell.js「已打开模块」：一个模块一个页签，点侧栏打开或切换，可关闭，刷新恢复）
//   state = { tabs: [{ key, query, search, seq }], active: key|null, seq }
//   不依赖 Vue / DOM，node 测试可直接 import

// 2026-12-03 P0 审计修复：10 个上限在财务场景下偏紧（同时核对多张凭证/单据很常见），提到 16。
export const MAX_TABS = 16;

const clone = s => ({ tabs: (s && Array.isArray(s.tabs) ? s.tabs : []).map(t => ({ ...t, query: { ...(t.query || {}) } })), active: s ? s.active : null, seq: (s && s.seq) || 0 });
const cleanQuery = q => Object.fromEntries(Object.entries(q || {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));

/**
 * 打开或切换到模块页签。
 * @param {object} s 当前状态
 * @param {string} key 模块
 * @param {object|null} query 明确的深链参数（null = 只切换，保留该页签已有筛选）
 * @param {{max?:number}} [opt]
 * @returns {{state:object, evicted:string|null, created:boolean}}
 */
export function openTab(s, key, query = null, opt = {}) {
  const max = opt.max || MAX_TABS;
  const n = clone(s); n.seq += 1;
  let t = n.tabs.find(x => x.key === key);
  const created = !t;
  if (!t) { t = { key, query: cleanQuery(query), search: '', seq: n.seq }; n.tabs.push(t); }
  else if (query) t.query = cleanQuery(query);
  t.seq = n.seq; n.active = key;
  let evicted = null;
  if (n.tabs.length > max) {
    // 超出上限：关闭最久未使用的非当前页签（与浏览器“最近使用”一致，不会关掉正在看的）
    const victim = n.tabs.filter(x => x.key !== key).sort((a, b) => a.seq - b.seq)[0];
    evicted = victim.key; n.tabs = n.tabs.filter(x => x !== victim);
  }
  return { state: n, evicted, created };
}

/** 关闭：当前页签关闭后激活其右侧（没有则左侧），与 2.0 一致 */
export function closeTab(s, key) {
  const n = clone(s);
  const i = n.tabs.findIndex(t => t.key === key);
  if (i < 0) return n;
  n.tabs.splice(i, 1);
  if (n.active === key) n.active = n.tabs.length ? n.tabs[Math.min(i, n.tabs.length - 1)].key : null;
  return n;
}

export function closeOthers(s, key) {
  const n = clone(s);
  n.tabs = n.tabs.filter(t => t.key === key);
  n.active = n.tabs.length ? key : null;
  return n;
}

export function closeRight(s, key) {
  const n = clone(s);
  const i = n.tabs.findIndex(t => t.key === key);
  if (i < 0) return n;
  const keep = n.tabs.slice(0, i + 1);
  if (!keep.some(t => t.key === n.active)) n.active = key;
  n.tabs = keep;
  return n;
}

export function closeAll(s) {
  const n = clone(s);
  n.tabs = []; n.active = null;
  return n;
}

/** 切换到相邻页签（dir = 1 右 / -1 左，循环） */
export function cycleTab(s, dir) {
  const n = clone(s);
  if (!n.tabs.length) return n;
  const i = Math.max(0, n.tabs.findIndex(t => t.key === n.active));
  const j = (i + (dir < 0 ? -1 : 1) + n.tabs.length) % n.tabs.length;
  n.seq += 1; n.active = n.tabs[j].key; n.tabs[j].seq = n.seq;
  return n;
}

/** 更新某页签的筛选参数（null/空串删除） */
export function patchQuery(s, key, patch) {
  const n = clone(s);
  const t = n.tabs.find(x => x.key === key);
  if (t) t.query = cleanQuery({ ...t.query, ...patch });
  return n;
}

/** 序列化（只存 key / query / 搜索词，供 localStorage） */
export function serialize(s) {
  return JSON.stringify({ v: 1, active: s.active, tabs: s.tabs.map(t => ({ key: t.key, query: cleanQuery(t.query), search: t.search || '', seq: t.seq || 0 })) });
}

/** 反序列化：丢弃未登记模块、重复与超限页签；损坏时返回空状态 */
export function deserialize(text, validKeys, max = MAX_TABS) {
  let o = null;
  try { o = JSON.parse(text || 'null'); } catch (e) { o = null; }
  const ok = new Set(validKeys || []);
  const out = { tabs: [], active: null, seq: 0 };
  if (!o || !Array.isArray(o.tabs)) return out;
  for (const t of o.tabs) {
    if (!t || !ok.has(t.key) || out.tabs.some(x => x.key === t.key)) continue;
    if (out.tabs.length >= max) break;
    const q = t.query && typeof t.query === 'object' && !Array.isArray(t.query) ? Object.fromEntries(Object.entries(t.query).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => [k, String(v)])) : {};
    out.tabs.push({ key: t.key, query: cleanQuery(q), search: typeof t.search === 'string' ? t.search.slice(0, 200) : '', seq: Number.isFinite(t.seq) ? t.seq : 0, pos: out.tabs.length });
  }
  out.active = out.tabs.some(t => t.key === o.active) ? o.active : (out.tabs[0] ? out.tabs[0].key : null);
  // 恢复“最近使用”顺序（超限淘汰依据）：按保存的 seq 排名重编号，当前页签最新
  [...out.tabs].sort((a, b) => (a.seq - b.seq) || (a.pos - b.pos)).forEach((t, i) => { t.seq = i + 1; });
  out.tabs.forEach(t => { delete t.pos; });
  out.seq = out.tabs.length + 1;
  const act = out.tabs.find(t => t.key === out.active); if (act) act.seq = out.seq;
  return out;
}
