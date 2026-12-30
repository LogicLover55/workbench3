// 凭证身份映射：pk_voucher ↔ 期间+凭证号，附号变更历史
// 存储：data/ncc_pk_map.json
const path = require("path");
const core = require("./core.cjs");

const FILE = path.join(__dirname, "..", "data", "ncc_pk_map.json");

function empty() { return { version: 1, updatedAt: "", books: {} }; }

function load() {
  const d = core.readJsonSafe(FILE, null);
  if (!d || !d.books) return empty();
  return d;
}

function save(d) {
  d.updatedAt = core.nowLocal();
  core.backupFile(FILE);
  core.atomicWrite(FILE, JSON.stringify(d, null, 1));
  return d;
}

function bookNode(d, book) {
  d.books[book] = d.books[book] || { vouchers: {}, hist: [] };
  d.books[book].vouchers = d.books[book].vouchers || {};
  d.books[book].hist = d.books[book].hist || [];
  return d.books[book];
}

/**
 * 写入/更新一张凭证（按 pk 身份）
 * @returns {{pk, created, numChanged, prevNum}}
 */
function upsert(d, book, v) {
  const pk = String(v.pk || v.pk_voucher || "");
  if (!pk) throw new core.ExtError("PARAM_INVALID", "upsert 缺 pk_voucher");
  const node = bookNode(d, book);
  const now = core.nowLocal();
  const prev = node.vouchers[pk];
  const num = Number(v.num);
  const item = {
    pk, year: Number(v.year), period: String(v.period), num,
    date: v.date || "", explanation: v.explanation || "",
    totalDebit: v.totalDebit == null ? null : Number(v.totalDebit),
    firstSeen: prev ? prev.firstSeen : now,
    lastSeen: now,
    deleted: 0,
  };
  node.vouchers[pk] = item;
  if (!prev) return { pk, created: true, numChanged: false, prevNum: null };
  if (Number(prev.num) !== num || String(prev.period) !== item.period) {
    node.hist.push({
      pk, year: item.year, period: item.period,
      from: Number(prev.num), to: num, at: now, reason: "num_changed",
    });
    return { pk, created: false, numChanged: true, prevNum: Number(prev.num) };
  }
  return { pk, created: false, numChanged: false, prevNum: num };
}

/** 用一次列表查询结果整体同步（含删除检测） */
function syncBook(d, book, year, vouchers) {
  const node = bookNode(d, book);
  const seen = new Set();
  let created = 0, changed = 0;
  for (const v of vouchers || []) {
    const r = upsert(d, book, { ...v, year: v.year || year });
    if (r.created) created++;
    if (r.numChanged) changed++;
    seen.add(r.pk);
  }
  let deleted = 0;
  for (const [pk, it] of Object.entries(node.vouchers)) {
    if (Number(it.year) !== Number(year)) continue;
    if (seen.has(pk)) continue;
    if (!it.deleted) {
      it.deleted = 1;
      it.lastSeen = core.nowLocal();
      node.hist.push({
        pk, year: it.year, period: it.period,
        from: Number(it.num), to: null, at: core.nowLocal(), reason: "deleted",
      });
      deleted++;
    }
  }
  return { total: seen.size, created, changed, deleted };
}

function resolve(book, year, period, num) {
  const d = load();
  const node = d.books[book];
  if (!node) return null;
  const p = String(period).padStart(2, "0");
  for (const it of Object.values(node.vouchers || {})) {
    if (Number(it.year) === Number(year) && String(it.period) === p && Number(it.num) === Number(num) && !it.deleted)
      return it;
  }
  return null;
}

/** 年份不确定时：优先给定年，找不到再退回任意年（用于台账号未写年份的场景） */
function resolveLoose(book, year, period, num) {
  const p = String(period).padStart(2, "0");
  if (year) {
    const hit = resolve(book, year, p, num);
    if (hit) return hit;
  }
  const d = load();
  const node = d.books[book];
  if (!node) return null;
  let fallback = null;
  for (const it of Object.values(node.vouchers || {})) {
    if (String(it.period) !== p || Number(it.num) !== Number(num) || it.deleted) continue;
    if (!fallback) fallback = it;
  }
  return fallback;
}

function history(book, pk) {
  const d = load();
  const node = d.books[book];
  if (!node) return [];
  return (node.hist || []).filter(h => h.pk === pk);
}

function get(book, pk) {
  const d = load();
  const node = d.books[book];
  return (node && node.vouchers && node.vouchers[pk]) || null;
}

/** 该号历史上对应过哪些 pk（判断"同一句 09期32号"到底指谁） */
function pksOfNumber(book, year, period, num) {
  const d = load();
  const node = d.books[book];
  if (!node) return [];
  const p = String(period).padStart(2, "0");
  const out = [];
  for (const it of Object.values(node.vouchers || {})) {
    if (Number(it.year) !== Number(year) || String(it.period) !== p) continue;
    if (Number(it.num) === Number(num)) out.push({ ...it, current: true });
  }
  for (const h of node.hist || []) {
    if (Number(h.year) !== Number(year) || String(h.period) !== p) continue;
    if (Number(h.from) !== Number(num)) continue;
    out.push({ pk: h.pk, num: h.from, current: false, movedTo: h.to, reason: h.reason, at: h.at });
  }
  return out.sort((a, b) => (a.current === b.current ? 0 : a.current ? -1 : 1));
}

function stats() {
  const d = load();
  const out = { books: {}, total: 0, deleted: 0, hist: 0 };
  for (const [b, node] of Object.entries(d.books || {})) {
    const vs = Object.values(node.vouchers || {});
    out.books[b] = {
      total: vs.length,
      deleted: vs.filter(v => v.deleted).length,
      hist: (node.hist || []).length,
    };
    out.total += vs.length;
    out.deleted += vs.filter(v => v.deleted).length;
    out.hist += (node.hist || []).length;
  }
  out.updatedAt = d.updatedAt || "";
  return out;
}

module.exports = { FILE, load, save, upsert, syncBook, resolve, resolveLoose, history, get, pksOfNumber, stats, empty };
