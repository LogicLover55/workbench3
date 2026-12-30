'use strict';
/**
 * P4 修订（2026-11-26）：单据三方对比的业务键对齐（纯函数，不读库、不依赖 Vue）。
 *   1. 票号：OA 附件票 invoice_no / 易税 inv_no（空则 keep_no）/ 凭证摘要·辅助核算里逐字出现的上述票号，
 *      同一票号在 ≥2 方出现即为一行「按票号对齐」；
 *   2. 映射：剩余明细按费用类型名（易税 cost_type_name ↔ 凭证科目选出的费用类型节点 ↔ OA 费用项目）归组，
 *      某一方剩余明细与其他方同类型金额（含已在票号行列示的，作为参照）构成一行「按费用项目/科目映射对齐」；
 *   3. 其余逐条列入「未对齐」，不计差额。
 *   差额 = 本行有值各方的 最大 − 最小（≥2 方才算，整数分）；合计行严格比对。不按金额排序硬对齐。
 */
const SIDES = ['oa', 'ncc', 'yishui'];

const sum = a => a.reduce((s, x) => s + (Number(x) || 0), 0);
const diffOf = vals => { const v = vals.filter(x => x != null); return v.length >= 2 ? Math.max(...v) - Math.min(...v) : null; };
const str = v => (v == null ? '' : String(v).trim());

/**
 * @param {object} input
 * @param {number|null} input.oaTotal  OA 合计（表单口径）
 * @param {number|null} [input.nccTotal] NCC 合计（缺省 = NCC 明细之和；无明细为 null）
 * @param {number|null} [input.yishuiTotal] 易税合计（缺省 = 易税明细之和；无明细为 null）
 * @param {Array<{ticket?:string, costKey?:string, cents:number, label:string}>} input.oa  OA 附件票
 * @param {Array<{text?:string, costKey?:string, role?:string, voucherId?:any, cents:number, label:string}>} input.ncc 凭证借方分录（已剔除资金类）
 * @param {Array<{ticket?:string, costKey?:string, cents:number, label:string, note?:string}>} input.yishui 易税明细（已去重）
 * @param {Array<object>} [input.unalignedExtra] 直接列入未对齐的明细（如去重并列待人工），{side, cents, label, note}
 * @param {object} opt { groups:{ticket,mapping,unaligned}, taxRoles:[], minTicketLength, ambiguous:[] }
 */
function alignThreeWay(input, opt = {}) {
  const G = opt.groups || { ticket: '按票号对齐', mapping: '按费用项目 / 科目映射对齐', unaligned: '未对齐' };
  const taxRoles = new Set(opt.taxRoles || ['tax']);
  const minLen = Number(opt.minTicketLength) || 6;
  const ambiguous = new Set((opt.ambiguous || []).map(str));
  const ck = v => { const s = str(v); return s && !ambiguous.has(s) ? s : null; };

  const items = [];
  (input.oa || []).forEach((x, i) => items.push({ side: 'oa', i, ticket: str(x.ticket) || null, costKey: ck(x.costKey), cents: Number(x.cents) || 0, label: x.label || '' }));
  (input.yishui || []).forEach((x, i) => items.push({ side: 'yishui', i, ticket: str(x.ticket) || null, costKey: ck(x.costKey), cents: Number(x.cents) || 0, label: x.label || '', note: x.note || null }));

  // NCC：票号只认 OA/易税 已出现的票号（摘要/辅助核算逐字包含）
  const known = [...new Set(items.map(x => x.ticket).filter(t => t && t.length >= minLen))].sort((a, b) => b.length - a.length);
  const ncc = (input.ncc || []).map((x, i) => {
    const text = String(x.text || '');
    const ticket = known.find(t => text.includes(t)) || null;
    return { side: 'ncc', i, ticket, costKey: ck(x.costKey), role: x.role || null, voucherId: x.voucherId == null ? null : x.voucherId, cents: Number(x.cents) || 0, label: x.label || '', taxAttached: false };
  });
  // 进项税并入：同一张凭证（无票号的）费用分录只映射到一个费用类型时，税额分录并入该类型
  const byV = new Map();
  for (const x of ncc) { if (!byV.has(x.voucherId)) byV.set(x.voucherId, []); byV.get(x.voucherId).push(x); }
  for (const list of byV.values()) {
    const keys = [...new Set(list.filter(x => !taxRoles.has(x.role) && !x.ticket).map(x => x.costKey))];
    const single = keys.length === 1 && keys[0] ? keys[0] : null;
    for (const x of list) if (taxRoles.has(x.role) && !x.ticket) { x.costKey = single; x.taxAttached = !!single; }
  }
  items.push(...ncc);

  const rows = { ticket: [], mapping: [], unaligned: [] };
  const used = new Set();
  const idOf = x => `${x.side}:${x.i}`;
  const labelsOf = list => [...new Set(list.map(x => x.label).filter(Boolean))].join('；') || null;
  const mk = (group, key, label, bySide, refSides = {}) => {
    const r = { kind: 'line', group, key, label };
    for (const s of SIDES) {
      const list = bySide[s] || [];
      r[s] = list.length ? sum(list.map(x => x.cents)) : null;
      r[s + 'Label'] = labelsOf(list);
      r[s + 'Count'] = list.length;
      if (refSides[s]) { r[s] = refSides[s].cents; r[s + 'Label'] = refSides[s].label; r[s + 'Ref'] = true; r[s + 'Count'] = refSides[s].count; }
    }
    r.diffCents = diffOf(SIDES.map(s => r[s]));
    return r;
  };

  // 1. 票号对齐
  const byTicket = new Map();
  for (const x of items) if (x.ticket) { if (!byTicket.has(x.ticket)) byTicket.set(x.ticket, []); byTicket.get(x.ticket).push(x); }
  for (const [t, list] of byTicket) {
    const sides = new Set(list.map(x => x.side));
    if (sides.size < 2) continue;
    const bySide = {}; for (const x of list) { (bySide[x.side] = bySide[x.side] || []).push(x); used.add(idOf(x)); }
    rows.ticket.push(mk('ticket', 'ticket:' + t, '票号 ' + t, bySide));
  }

  // 2. 费用项目 / 科目映射对齐
  const left = items.filter(x => !used.has(idOf(x)));
  const keys = [...new Set(left.map(x => x.costKey).filter(Boolean))];
  for (const k of keys) {
    const mine = left.filter(x => x.costKey === k);
    const bySide = {}; for (const x of mine) (bySide[x.side] = bySide[x.side] || []).push(x);
    const refs = {};
    for (const s of SIDES) {
      if (bySide[s]) continue;
      const done = items.filter(x => x.side === s && used.has(idOf(x)) && x.costKey === k);
      if (done.length) refs[s] = { cents: sum(done.map(x => x.cents)), label: '已在票号行列示（参照）', count: done.length };
    }
    if (Object.keys(bySide).length + Object.keys(refs).length < 2) continue;
    mine.forEach(x => used.add(idOf(x)));
    const r = mk('mapping', 'cost:' + k, '费用类型 ' + k, bySide, refs);
    if (mine.some(x => x.taxAttached)) r.note = '含进项税分录（同凭证单一费用类型并入）';
    rows.mapping.push(r);
  }

  // 3. 未对齐：逐条
  for (const x of items.filter(y => !used.has(idOf(y)))) {
    const r = { kind: 'line', group: 'unaligned', key: 'u:' + idOf(x), label: (x.ticket ? '票号 ' + x.ticket + ' · ' : '') + ({ oa: 'OA', ncc: 'NCC', yishui: '易税' }[x.side]) + (x.costKey ? ' · ' + x.costKey : '') };
    for (const s of SIDES) { r[s] = s === x.side ? x.cents : null; r[s + 'Label'] = s === x.side ? (x.label || null) : null; }
    r.side = x.side; r.ticket = x.ticket || null; r.costKey = x.costKey || null; r.diffCents = null;
    if (x.note) r.note = x.note;
    rows.unaligned.push(r);
  }
  for (const x of input.unalignedExtra || []) {
    const r = { kind: 'line', group: 'unaligned', key: 'x:' + (x.key || rows.unaligned.length), label: x.label || '' };
    for (const s of SIDES) { r[s] = s === x.side ? Number(x.cents) || 0 : null; r[s + 'Label'] = s === x.side ? (x.label || null) : null; }
    r.side = x.side; r.diffCents = null; r.note = x.note || null; r.excluded = true;
    rows.unaligned.push(r);
  }

  const total = { kind: 'total', label: '合计',
    oa: input.oaTotal == null ? null : Number(input.oaTotal),
    ncc: input.nccTotal !== undefined ? input.nccTotal : ((input.ncc || []).length ? sum(input.ncc.map(x => x.cents)) : null),
    yishui: input.yishuiTotal !== undefined ? input.yishuiTotal : ((input.yishui || []).length ? sum(input.yishui.map(x => x.cents)) : null) };
  total.diffCents = diffOf([total.oa, total.ncc, total.yishui]);

  const groups = ['ticket', 'mapping', 'unaligned'].map(k => ({ key: k, label: G[k] || k, rows: rows[k] }));
  return { total, groups, rows: [...rows.ticket, ...rows.mapping, ...rows.unaligned] };
}

module.exports = { alignThreeWay, diffOf };
