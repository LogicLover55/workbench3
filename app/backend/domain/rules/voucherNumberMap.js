'use strict';
/**
 * 凭证号段映射（3.0，纯函数，无 IO）：2026-12-15（用户授权：号段映射 + F-382 分流）
 *
 * 背景：NCC 里删除/插入凭证会让同期间后续凭证整体重排（如删 12 期 11 号 → 12 号变 11 号……）。
 * 本地「凭证↔发票 / 凭证↔单据」关系按凭证主键存，不随重排改动；易税侧只记「期间 + 凭证号」，
 * 重排后同一张票在易税里的现值与本凭证现号/历史号对不上，必须分清三种情况：
 *   at_current   易税现值 = 本凭证现号（已到位）
 *   own_history  易税现值 = 本凭证历史号 → 重排碰撞（本票确实属于本凭证，只是号旧了）
 *   other_owner  易税现值既非现号也非历史号，而该号现属另一张现存凭证（号写错 or 票被改挂）
 *   vacant       易税现值对应号目前无现存凭证（可改写成现号，不存在占用冲突）
 * 历史号来源：ncc_voucher_history（syncDaily.upsertVouchers 在期间/凭证号变化时写入）。
 */
const VERSION = 'voucher-number-map-v3.0';

function normNo(v) { return String(v == null ? '' : v).trim(); }

/** 历史行归一成 [{bookPeriod, bookNo}]（去重、过滤空号） */
function historyList(rows) {
  const out = []; const seen = new Set();
  for (const r of (rows || [])) {
    if (!r) continue;
    const bp = String(r.bookPeriod || r.book_period || '').trim();
    const bn = normNo(r.bookNo != null ? r.bookNo : r.voucher_no);
    if (!bp || !bn) continue;
    const k = `${bp}/${bn}`;
    if (seen.has(k)) continue;
    seen.add(k); out.push({ bookPeriod: bp, bookNo: bn });
  }
  return out;
}

/**
 * 号段轨迹（旧号 → 新号）：按 seen_at 排序，相邻号变化记一条；
 * 传入 current 时补上「最后一次历史号 → 当前号」一段。
 */
function transitions(rows, current) {
  const list = (rows || []).filter(Boolean).map((r, i) => ({
    period: String(r.period != null ? r.period : (r.bookPeriod || '')).replace(/^\d{4}-/, ''),
    no: normNo(r.voucher_no != null ? r.voucher_no : (r.voucherNo != null ? r.voucherNo : r.bookNo)),
    seenAt: String(r.seen_at || r.seenAt || ''), i,
  })).filter(x => x.no)
    .sort((a, b) => (a.seenAt || '').localeCompare(b.seenAt || '') || a.i - b.i);
  const out = [];
  let prev = null;
  for (const x of list) {
    if (prev && prev.no !== x.no) out.push({ from: prev.no, to: x.no, period: x.period || prev.period || '' });
    prev = x;
  }
  if (current) {
    const cur = typeof current === 'object'
      ? { period: String(current.period != null ? current.period : (current.bookPeriod || '')).replace(/^\d{4}-/, ''), no: normNo(current.bookNo != null ? current.bookNo : current.voucher_no) }
      : { period: '', no: normNo(current) };
    if (cur.no && prev && prev.no !== cur.no) out.push({ from: prev.no, to: cur.no, period: cur.period || prev.period || '' });
  }
  return out;
}

/**
 * 判定易税现值属于哪一类（F-378 历史号 / F-382 他凭证占用 的分流依据）。
 * @param {object} p
 * @param {string} p.targetPeriod 本凭证目标期间（YYYY-MM）
 * @param {string|number} p.currentNo 本凭证现号
 * @param {Array<{bookPeriod:string,bookNo:string}>} p.history 本凭证历史号
 * @param {string} p.ysPeriod 易税现值的期间（YYYY-MM）
 * @param {string|number} p.ysNo 易税现值的凭证号
 * @param {object|null} p.owner 易税现值对应号在 NCC 的现存凭证（必须不是本凭证；无则 null/undefined）
 */
function classify({ targetPeriod, currentNo, history, ysPeriod, ysNo, owner }) {
  const tp = String(targetPeriod || ''); const yp = String(ysPeriod || '');
  const cur = normNo(currentNo); const ys = normNo(ysNo);
  if (yp === tp && ys === cur) return { kind: 'at_current' };
  if (ys) {
    const hit = historyList(history).find(h => h.bookPeriod === yp && h.bookNo === ys);
    if (hit) return { kind: 'own_history', oldNo: ys, owner: owner || null };
  }
  if (owner) return { kind: 'other_owner', owner };
  return { kind: 'vacant' };
}

/** 展示用短串：「期间/号」（期间为空显示「空」） */
function label(ysPeriod, ysNo) { return `${ysPeriod || '空'}/${normNo(ysNo) || '空'}`; }

module.exports = { VERSION, classify, transitions, historyList, label, normNo };
