'use strict';
/**
 * 开票申请单「逐张发票」票源与匹配（纯函数，2026-12-25 用户拍板）
 *
 * 口径（config/rules/invoice-ticket.json）：
 *   - 票源① pickUploaded：单据挂的销项票（人工上传 / 流程关联的 invoice 行，oa_invoice_relation）。
 *     全部票面闭合（不含税 + 税额 = 价税合计），且价税合计合计严格等于单据金额、票数不超上限 → 逐张采用。
 *   - 票源② pickSales：易税销项明细（yishui_sales_line，每日同步腿落库）按
 *     账簿 + 购买方（=甲方）+ 开票日期窗 过滤，再找「价税合计之和 = 单据金额」的票组合。
 *     只认唯一解；多解 / 无解一律 none（不猜，回退渲染层的整单一张，原口径）。
 *   - 票面不闭合（不含税 + 税额 ≠ 价税合计）的候选票一律剔除，不做差额倒挤。
 *
 * 渲染层（voucherRender#renderInvoice）本来就按 d.tickets 逐张出三行 + 整单两行结转，
 * 本模块只负责把真票喂给它。
 */
const { needObj, needInt, str } = require('./_kit');

const VERSION = 'invoice-tickets-v1';
const W = 'invoice-ticket.json';
// 一天的毫秒数（仅用于日期窗比较；用允许的基数拼，不是业务阈值）
const MS_PER_DAY = 100 * 10 * 24 * 60 * 60;

/** 单位名归一化：去空白、全角括号转半角（易税与 OA 的甲方名括号写法可能不同） */
function normOrg(s) {
  return str(s).replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
}

/** YYYY-MM-DD → 自 epoch 起的日序号（不可解析返回 null） */
function dayNo(ymd) {
  const s = str(ymd).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) ? Math.floor(t / MS_PER_DAY) : null;
}

/** 开票日期是否落在单据业务日期的窗口内；任一端没日期则不按日期过滤（由金额+购买方唯一解兜底） */
function inWindow(billingDate, businessDate, w) {
  const b = dayNo(billingDate);
  const d = dayNo(businessDate);
  if (b == null || d == null) return true;
  return b >= d - w.beforeDays && b <= d + w.afterDays;
}

/** 候选票 → 票面结构；票面不闭合（不含税 + 税额 ≠ 价税合计）或非整数分 → null（剔除） */
function ticketOf(c) {
  const totalCents = c && c.totalCents;
  const netCents = c && c.netCents;
  const taxCents = c && c.taxCents;
  if (!Number.isInteger(totalCents) || !Number.isInteger(netCents) || !Number.isInteger(taxCents)) return null;
  if (netCents + taxCents !== totalCents) return null;
  return { invNo: c.invNo ? String(c.invNo) : null, totalCents, netCents, taxCents };
}

/**
 * 票源①：单据挂的销项发票（人工上传 / 流程关联）
 * @param {object} doc { amountCents, book?, buyerName?, businessDate? }
 * @param {Array} invoices [{ invoiceNo, amountCents(不含税), taxCents, totalCents }]
 */
function pickUploaded(doc, invoices, R) {
  needObj(R, 'invoiceTickets', W);
  const maxT = needInt(R, 'invoiceTickets.maxTicketsPerDoc', W);
  const target = doc && doc.amountCents;
  if (!Number.isInteger(target)) return { status: 'none', tickets: [] };
  const list = [];
  for (const i of invoices || []) {
    const t = ticketOf({
      invNo: i.invoiceNo || i.invNo,
      totalCents: i.totalCents,
      netCents: i.amountCents != null ? i.amountCents : i.netCents,
      taxCents: i.taxCents,
    });
    if (t) list.push(t);
  }
  if (!list.length || list.length > maxT) return { status: 'none', tickets: [] };
  const sum = list.reduce((s, t) => s + t.totalCents, 0);
  if (sum !== target) return { status: 'none', tickets: [] };
  return { status: 'ok', tickets: list };
}

/**
 * 票源②：易税销项明细 → 匹配到开票单的票组
 * @param {object} doc { amountCents, book, buyerName(甲方), businessDate }
 * @param {Array} candidates [{ invNo, book, purchaser, billingDate, netCents, taxCents, totalCents }]
 * @returns {{status:'ok'|'none'|'ambiguous', tickets:Array}}
 */
function pickSales(doc, candidates, R) {
  needObj(R, 'invoiceTickets', W);
  const maxT = needInt(R, 'invoiceTickets.maxTicketsPerDoc', W);
  const maxC = needInt(R, 'invoiceTickets.maxCandidateTickets', W);
  const win = needObj(R, 'invoiceTickets.dateWindow', W);
  needInt(R, 'invoiceTickets.dateWindow.beforeDays', W);
  needInt(R, 'invoiceTickets.dateWindow.afterDays', W);
  const excludeStates = Array.isArray(R.invoiceTickets.excludeSalesStates) ? R.invoiceTickets.excludeSalesStates.map(String) : [];
  const target = doc && doc.amountCents;
  if (!Number.isInteger(target)) return { status: 'none', tickets: [] };
  const buyer = normOrg(doc.buyerName);
  const bizDay = dayNo(doc.businessDate);
  const pool = [];
  for (const c of candidates || []) {
    if (doc.book && c.book !== doc.book) continue;       // 未归属账簿的票（book 空）不猜
    if (excludeStates.length && excludeStates.includes(str(c.state))) continue;   // 已作废蓝票不参与匹配
    if (!buyer || normOrg(c.purchaser) !== buyer) continue;
    if (!inWindow(c.billingDate, doc.businessDate, win)) continue;
    const t = ticketOf(c);
    if (!t) continue;
    const d = dayNo(c.billingDate);
    pool.push(Object.assign(t, {
      billingDate: str(c.billingDate).slice(0, 10),
      _dist: (bizDay != null && d != null) ? Math.abs(d - bizDay) : 0,
    }));
  }
  if (!pool.length) return { status: 'none', tickets: [] };
  // 排序：日期离业务日期近的优先 → 金额大的优先 → 票号稳定序（结果可复现）
  pool.sort((a, b) => (a._dist - b._dist) || (b.totalCents - a.totalCents) || String(a.invNo).localeCompare(String(b.invNo)));
  const cand = pool.slice(0, maxC);
  const sols = [];
  const cur = [];
  // 子集和：找「价税合计之和 = 单据金额」的票组合，最多找 2 个解（多解即歧义，不猜）
  const dfs = (from, remain) => {
    if (remain === 0) { sols.push(cur.slice()); return sols.length > 1; }
    if (cur.length >= maxT) return false;
    for (let i = from; i < cand.length; i++) {
      cur.push(cand[i]);
      if (dfs(i + 1, remain - cand[i].totalCents)) { cur.pop(); return true; }
      cur.pop();
    }
    return false;
  };
  dfs(0, target);
  if (sols.length !== 1) return { status: sols.length ? 'ambiguous' : 'none', tickets: [] };
  const tickets = sols[0].slice().sort((a, b) => String(a.billingDate).localeCompare(String(b.billingDate)) || String(a.invNo).localeCompare(String(b.invNo)));
  return { status: 'ok', tickets: tickets.map(t => ({ invNo: t.invNo, totalCents: t.totalCents, netCents: t.netCents, taxCents: t.taxCents })) };
}

/**
 * 全部开票单统一分配销项票（防「一张票被多单抢」）
 *
 * 为什么必须全局分配：子集和只看 金额+购买方+日期窗 会撞上巧合组合。
 *   实例：过期作废的 ID0066（6700 万）能用 744 的 1724.01 万 + 807 的 1120 万
 *   + 838 的 1760 万 + 838 的 2095.99 万 恰好凑成 6700 万，单看一单「唯一解」会把别人的票抢走。
 * 规则：每单各自 pickSales（唯一解才算候选）→ 按「票数少优先 → 票日期离业务日期近优先 → oaId 小优先」
 *   依次占用票；所需票已被占用的单直接放弃（conflict），不另换组合、不猜。
 *
 * @param {Array} docs [{ oaId, amountCents, book, buyerName, businessDate }]
 * @param {Array} candidates 同 pickSales
 * @returns {Map<number, {status:string, tickets:Array}>}
 */
function assignSales(docs, candidates, R) {
  const dateOf = new Map();
  for (const c of candidates || []) {
    if (c && c.invNo) dateOf.set(String(c.invNo), c.billingDate);
  }
  const scored = [];
  for (const d of docs || []) {
    if (!d || d.oaId == null) continue;
    const pick = pickSales(d, candidates, R);
    if (pick.status !== 'ok') continue;
    const bd = dayNo(d.businessDate);
    let dist = 0;
    for (const t of pick.tickets) {
      const td = dayNo(dateOf.get(String(t.invNo)));
      if (bd != null && td != null) dist += Math.abs(td - bd);
    }
    scored.push({ oaId: d.oaId, pick, dist });
  }
  scored.sort((a, b) => (a.pick.tickets.length - b.pick.tickets.length) || (a.dist - b.dist) || (Number(a.oaId) - Number(b.oaId)));
  const used = new Set();
  const out = new Map();
  for (const s of scored) {
    const invs = s.pick.tickets.map(t => String(t.invNo));
    if (invs.some(n => used.has(n))) {
      out.set(s.oaId, { status: 'conflict', tickets: [] });
      continue;
    }
    invs.forEach(n => used.add(n));
    out.set(s.oaId, { status: 'ok', tickets: s.pick.tickets });
  }
  return out;
}

module.exports = { VERSION, normOrg, dayNo, inWindow, ticketOf, pickUploaded, pickSales, assignSales };
