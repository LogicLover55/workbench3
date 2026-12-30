'use strict';
/**
 * P4 只读聚合接口（全部 GET；只读 SELECT + P2 规则层计算，不写库、不调外部系统）：
 *   首页三栏 / 异常原因卡片 / 原因清单 / 单据全链路（时间线+三方对比+阻断依据）/ 期末月结清单 / external-facts 条目
 *   2.1 同 URL 接口由 P3（backend/api/routes.js + dispatch.js）提供，本模块只加 /api/v3/* 新接口。
 */
const fs = require('fs');
const path = require('path');
const { getModel, loadBoard } = require('./readModel');
const { alignThreeWay } = require('./compare3');
const { createLists } = require('./lists');
const N = require('../../domain/rules');

/** config/compare-align.json（三方对比对齐口径；缺失即报错，不兜底） */
function loadAlign(cfg) {
  const f = path.join(cfg.root, 'config', 'compare-align.json');
  if (!fs.existsSync(f)) throw new Error('缺少配置 config/compare-align.json');
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const k of ['groups', 'oaCompare', 'ticket', 'mapping']) if (!c[k]) throw new Error(`compare-align.json 缺 ${k}`);
  return c;
}

const num = v => (v == null || v === '' ? null : Number(v));
const sum = a => a.reduce((x, y) => x + (Number(y) || 0), 0);
/** 整数分 → 元文本（千分位、2 位小数，纯整数运算） */
const yuanText = c => { if (c == null) return '--'; const n = Math.round(Number(c)); const a = Math.abs(n); return (n < 0 ? '-' : '') + String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + String(a % 100).padStart(2, '0'); };
const csv = v => (v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : []);

function scopeOf(q) {
  return { book: q.get('book') || q.get('project') || null, period: q.get('period') || null };
}
const inBook = (item, book) => !book || (item.books || []).includes(book);
const inPeriod = (item, period) => !period || item.month === period;

function createApi(cfg, db) {
  const R = cfg.rules;
  const ALIGN = loadAlign(cfg);
  const costNodes = db.prepare("SELECT code, name FROM v3_yishui_cost_subject WHERE parent_code IS NOT NULL AND parent_code <> ''").all().map(n => ({ code: String(n.code), name: n.name }));
  const costNameOf = code => { const r = N.costType.pick(String(code || ''), costNodes, R); return r.status === 'matched' ? r.node.name : null; };
  // 11-26 11:45：三方对比 OA 合计与规则层/读模型统一口径（oa-amount.json：先标题金额，再表单字段），不再另设对比字段优先级
  const M = q => getModel(cfg, db, { refresh: q.get('refresh') === '1' });
  const statusMeta = R.status.states;
  const excLabel = t => (R.exceptions.types[t] ? R.exceptions.types[t].label : t);

  const reasonMeta = (m, key) => {
    const r = m.board.reasons[key];
    if (r) return { key, ...r };
    const t = key.startsWith('exc:') ? key.slice(4) : key;
    const x = R.exceptions.types[t];
    return { key, column: 'decide', label: x ? x.label : t, unit: '条', desc: x ? x.action : '', refs: [] };
  };
  const reasonItems = (m, key, sc) => [...((m.reasons.get(key) || new Map()).values())].filter(i => inBook(i, sc.book) && inPeriod(i, sc.period));
  const docsIn = (m, sc) => m.docs.filter(d => m.docState.get(d.id).inScope && (!sc.book || d.project === sc.book) && (!sc.period || m.monthOf(d.business_date || d.completed_at) === sc.period));

  // 2026-12-22：月结清单「卡住」口径 —— 只算未闭环单据（status group !== 'done'）。
  //   发票/凭证/草稿级原因按关联单据判定是否仍未闭环，期间按关联单据的业务月归属
  //   （原实现直接取原因全集：已闭环单据上的历史发票/异常也被计入，5–8 月全闭环仍显示发票匹配卡住）。
  const linkRevCache = new WeakMap();
  const linkRevOf = m => {
    let r = linkRevCache.get(m);
    if (r) return r;
    r = { invoice: new Map(), voucher: new Map(), draft: new Map() };
    const add = (map, key, oaId) => { if (!map.has(key)) map.set(key, []); map.get(key).push(Number(oaId)); };
    for (const [oaId, rows] of m.invByOa) for (const x of rows) add(r.invoice, x.id, oaId);
    for (const [oaId, rows] of m.vouByOa) for (const x of rows) add(r.voucher, x.id, oaId);
    for (const [oaId, d] of m.draftByOa) add(r.draft, d.id, oaId);
    linkRevCache.set(m, r);
    return r;
  };
  const linkedDocIds = (m, item) => {
    const rev = linkRevOf(m);
    return item.objectType === 'oa' ? [Number(item.objectId)] : ((rev[item.objectType] && rev[item.objectType].get(item.objectId)) || []);
  };
  const openDocIdsOf = (m, item, sc) => {
    return linkedDocIds(m, item).filter(id => {
      const d = m.docById.get(id); const st = m.docState.get(id);
      if (!d || !st || !st.inScope || st.statusView.terminal) return false;
      if (sc.book && d.project !== sc.book) return false;
      if (sc.period && m.monthOf(d.business_date || d.completed_at) !== sc.period) return false;
      return true;
    });
  };
  const stuckItems = (m, key, sc) => reasonItems(m, key, { book: sc.book, period: null }).filter(i => openDocIdsOf(m, i, sc).length > 0);
  // 2026-12-22：三栏待办/原因项清单口径 —— 只剔除「关联单据全部已闭环/无需处理」的历史原因项；
  //   没有任何关联单据的发票级原因（未挂单据的发票）仍保留，它们不是历史单据的残留。
  const boardItems = (m, key, sc) => reasonItems(m, key, { book: sc.book, period: null }).filter(i => {
    const ids = linkedDocIds(m, i);
    if (!ids.length) return true;
    return openDocIdsOf(m, i, sc).length > 0;
  });

  // ---------- A. v3 聚合 ----------
  function todoBoard(q) {
    const m = M(q); const sc = scopeOf(q);
    const cols = { decide: [], wait: [], auto: [] };
    for (const key of m.reasons.keys()) {
      const meta = reasonMeta(m, key); const items = boardItems(m, key, sc);
      if (!items.length || meta.column === 'auto') continue;
      cols[meta.column].push({ key, label: meta.label, count: items.length, unit: meta.unit, missing: meta.missing || null, after: meta.after || null, desc: meta.desc || null, refs: meta.refs || [] });
    }
    cols.decide.sort((a, b) => b.count - a.count); cols.wait.sort((a, b) => b.count - a.count);
    const ds = docsIn(m, sc); const blockedKeys = new Set([...cols.decide, ...cols.wait].map(x => x.key));
    let inProgress = 0, closed = 0, na = 0;
    for (const d of ds) {
      const s = m.docState.get(d.id);
      if (s.statusView.exempt) na++;
      else if (s.statusView.terminal) closed++;
      else if (s.statusView.todo && !s.reasonKeys.some(k => blockedKeys.has(k))) inProgress++;
    }
    const ac = m.board.autoCounts;
    cols.auto = [
      { key: 'inProgress', label: ac.inProgress.label, count: inProgress, unit: '单' },
      { key: 'closed', label: ac.closed.label, count: closed, unit: '单' },
      { key: 'notApplicable', label: ac.notApplicable.label, count: na, unit: '单' },
      { key: 'outOfScope', label: ac.outOfScope.label, count: reasonItems(m, 'out_of_scope', sc).length, unit: '张', grey: true },
    ];
    return { ok: true, data: { scope: sc, columns: Object.entries(m.board.columns).map(([k, v]) => ({ key: k, label: v.label, note: v.note, items: cols[k] })), builtAt: m.builtAt, docTotal: ds.length } };
  }

  /**
   * 异常原因卡片（2026-12-07 统一口径：**按异常记录条数**）
   * 旧版按规则层「原因命中」计数（同一单据多个原因会重复计），与异常中心逐条明细、侧栏角标
   * 三处数字不一致。现在唯一口径 = statusModel.exceptionModel().open 的记录条数，
   * 卡片只是它的分组视图，卡片数量之和恒等于 total。key 由原因键改为异常类型（exception_type）。
   */
  function reasonCards(q) {
    const sc = scopeOf(q);
    const d = require('../../app/queries').workbenchExceptions({ pageSize: 1 });
    const EX_TYPES = R.exceptions.types || {};
    const T = loadBoard(cfg);
    const reasonsCfg = T.reasons || {};
    const mapTo = T.exceptionReason || {};
    const items = (d.byType || []).map(t => {
      const key = t.exception_type;
      const x = EX_TYPES[key] || {};
      const r = reasonsCfg[mapTo[key] || ('exc:' + key)] || {};
      return {
        key, label: x.label || r.label || key, column: r.column || 'decide', grey: !!r.grey,
        count: Number(t.c) || 0, unit: '条', amountCents: Number(t.amountCents) || 0,
        desc: x.action || r.desc || null, missing: r.missing || null, after: r.after || null,
        refs: r.refs || [], objectType: null, source: 'exception',
      };
    });
    // 灰卡：范围外·不处理 —— 它不是异常记录，只是"这些票按规则不进闭环"的提示，
    // 保留在末尾（grey=1）但不计入 total，避免口径里混进非异常。
    // 范围外发票没有账簿归属，按账簿筛会过滤成 0（旧版同样取不到），所以这里固定全局口径。
    try {
      const oos = reasonItems(M(q), 'out_of_scope', { book: null, period: null }).length;
      if (oos) {
        const r = reasonsCfg.out_of_scope || {};
        items.push({
          key: 'out_of_scope', label: r.label || '范围外·不处理', column: r.column || 'auto', grey: true,
          count: oos, unit: '张', amountCents: 0, desc: r.desc || null, missing: null, after: null,
          refs: r.refs || [], objectType: null, source: 'reason',
        });
      }
    } catch (e) { /* 灰卡只是提示，取不到不影响主口径 */ }
    items.sort((a, b) => (a.grey - b.grey) || (b.count - a.count) || a.key.localeCompare(b.key));
    return { ok: true, data: { scope: sc, total: items.filter(x => !x.grey).reduce((s, x) => s + x.count, 0), items, builtAt: new Date().toISOString() } };
  }

  /**
   * 异常记录清单（2026-12-07）：按异常类型出记录，与卡片、角标、逐条明细同源。
   * 用显式参数 ?exception=<type> 分流——不能靠"key 是否是异常类型"猜，
   * 因为 amount_mismatch / invoice_short 这类既是有待办板的"原因键"又是异常类型，
   * 同一个 URL 隐式换语义会让待办板的数量与清单数量对不上。
   */
  function exceptionItems(q, type) {
    const d = require('../../app/queries').workbenchExceptions({ type, pageSize: 500 });
    const rows = (d.items || []).map(x => ({
      objectType: x.object_type, objectId: x.object_id, docNo: x.docNo, title: x.title,
      books: x.books || [], bookLabels: x.books || [], month: x.month,
      amountCents: x.amountCents, reason: x.reason, recommendedAction: x.recommended_action,
      exceptionType: x.exception_type, status: x.status, created_at: x.created_at, reasonKey: type,
      reasonLabel: (R.exceptions.types[type] || {}).label || type,
    }));
    return { ok: true, data: { scope: scopeOf(q), total: Number(d.total) || 0, items: rows, meta: [{ key: type, label: (R.exceptions.types[type] || {}).label || type, unit: '条' }] } };
  }

  function items(q, key) {
    const exType = q.get('exception');
    if (exType) return exceptionItems(q, exType);
    const m = M(q); const sc = scopeOf(q);
    const keys = key ? [key] : csv(q.get('reason'));
    const statuses = csv(q.get('status'));
    const openOnly = q.get('open') === '1';
    const out = [];
    const docExtra = i => { if (i.objectType !== 'oa') return {}; const d = m.docById.get(Number(i.objectId)); const s = m.docState.get(Number(i.objectId)); return d && s ? { oaId: d.id, status: s.status, statusLabel: (statusMeta[s.status] || {}).label || s.status, processType: d.process_type, applicant: d.applicant, completedAt: d.completed_at } : {}; };
    const FLAG_OF = { seller_tax_pending: R.invoiceMatch.sellerTaxMissing.flag, out_of_scope: R.invoiceMatch.formal.periodScope.status, oa_amount_unsourced: R.oaAmount.blockCode };
    for (const k of keys) for (const i of (openOnly ? boardItems(m, k, sc) : reasonItems(m, k, sc))) out.push({ ...i, ...docExtra(i), flags: FLAG_OF[k] ? [FLAG_OF[k]] : [], bookLabels: (i.books || []).map(m.bookLabel), reasonKey: k, reasonLabel: reasonMeta(m, k).label });
    if (statuses.length) for (const d of docsIn(m, sc)) { const s = m.docState.get(d.id); if (statuses.includes(s.status)) out.push({ objectType: 'oa', objectId: d.id, docNo: d.doc_no, title: d.title, books: [d.project], month: m.monthOf(d.business_date || d.completed_at), amountCents: d.amount_cents, reason: (statusMeta[s.status] || {}).next || '', reasonKey: 'status:' + s.status, status: s.status }); }
    const limit = Math.min(5000, Number(q.get('limit')) || 2000);
    return { ok: true, data: { scope: sc, total: out.length, items: out.slice(0, limit), meta: keys.map(k => reasonMeta(m, k)) } };
  }

  /**
   * 链路节点口径（2026-12-08 用户裁定，对齐 2.1 vouchers.html#chainCell）：
   *   发票 = 有对应流程的发票 + 抵扣额已定（D2 口径）
   *   易税 = 关联发票的易税行 operate_status ∈ 10/15/20（已提交）；无票 = 不适用
   *   回写 = 易税行 book_period/book_no 与所属凭证期间号一致；无凭证 = 未到（绝不算完成）
   * 旧实现把「无凭证所以不用回写」当成「回写完成」，导致 NCC 还是草稿时回写已打绿勾。
   */
  const YS_SUBMITTED = (R.yishuiStatus && Array.isArray(R.yishuiStatus.submitted) ? R.yishuiStatus.submitted : []).map(String);
  function chain(q, oaId) {
    const m = M(q); const id = Number(oaId); const d = m.docById.get(id);
    if (!d) return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: '单据不存在' } } };
    const s = m.docState.get(id);
    const checks = new Map(((s.closure && s.closure.checks) || []).map(c => [c.key, c]));
    // 易税明细：同一 (pro_id, keep_no 缺则 inv_no, amount_tax_cents) 多次抓取只取 fetched_at 最新一份（P2 裁决 F-285 修订，invoiceMatch.dedupeLatest）
    const ysRaw = []; const ysSeen = new Set();
    for (const r of m.invByOa.get(id) || []) for (const l of m.yLinesByNo.get((m.invById.get(r.id) || r).invoice_no) || []) if (!ysSeen.has(l.id)) { ysSeen.add(l.id); ysRaw.push(l); }
    const dd = N.invoiceMatch.dedupeLatest(ysRaw.map(l => ({ id: l.id, proId: l.pro_id, keepNo: l.keep_no, invoiceNo: l.inv_no, amountCents: l.amount_tax_cents, fetchedAt: l.fetched_at })), R);
    const keptYs = new Set(dd.kept.map(h => h.id)); const staleYs = new Set(dd.stale.map(h => h.id));
    const ysState = l => (keptYs.has(l.id) ? 'kept' : (staleYs.has(l.id) ? 'stale' : 'tie'));
    const invs = (m.invByOa.get(id) || []).map(r => {
      const i = m.invById.get(r.id) || r; const st = m.invState.get(r.id) || {};
      const ys = (m.yLinesByNo.get(i.invoice_no) || []).map(l => ({ id: l.id, proId: l.pro_id, invNo: l.inv_no, keepNo: l.keep_no, bookPeriod: l.book_period, bookNo: l.book_no, amountTaxCents: l.amount_tax_cents, taxCents: l.tax_cents, deductionCents: l.deduction_cents, operateStatus: l.operate_status, costType: l.cost_type, costTypeName: l.cost_type_name, fetchedAt: l.fetched_at, dedupe: ysState(l) }));
      return { id: i.id, invoiceNo: i.invoice_no, invoiceDate: i.invoice_date, invoiceType: i.invoice_type, sellerName: i.seller_name, sellerTaxNo: i.seller_tax_no, totalCents: i.total_cents, taxCents: i.tax_cents, collectionStatus: i.collection_status, costItem: r.cost_item || null, match: st.match || null, flags: st.flags || [], deduction: st.deduction || null,
        deductionClass: (st.deduction && st.deduction.cls) || null, deductionRequired: !!(st.deduction && st.deduction.cls === 'deductible'), yishuiLines: ys };
    });
    const vous = (m.vouByOa.get(id) || []).map(v => {
      const full = m.vouchersAll.find(x => x.id === v.id) || v; const bal = m.vouState.get(v.id) || {};
      return { id: v.id, book: v.book, fiscalYear: v.fiscal_year, period: v.period, voucherNo: v.voucher_no, summary: full.summary, debitCents: v.debit_cents, allocationCents: v.allocation_cents, postingStatus: v.posting_status, balance: bal,
        lines: (m.linesByV.get(v.id) || []).map(l => ({ lineNo: l.line_no, summary: l.summary, subjectCode: l.subject_code, subjectName: l.subject_name, subjectPath: l.subject_path, debitCents: l.debit_cents, creditCents: l.credit_cents, auxJson: l.aux_json || null })) };
    });
    const sum = a => a.reduce((x, y) => x + (Number(y) || 0), 0);
    const ysAll = []; const seen = new Set(); invs.forEach(i => i.yishuiLines.forEach(l => { if (!seen.has(l.id) && l.dedupe === 'kept') { seen.add(l.id); ysAll.push(l); } }));
    const ysTies = []; invs.forEach(i => i.yishuiLines.forEach(l => { if (l.dedupe === 'tie' && !seen.has('t' + l.id)) { seen.add('t' + l.id); ysTies.push(l); } }));
    const amount = s.amount || {};
    const fieldName = k => { const f = (m.fieldsByOa.get(id) || []).find(x => x.field_key === k); return f ? (f.field_name || k) : k; };
    const amountSourceText = a => (!a || !a.ok ? '' : (a.fieldKey ? `${a.reason}「${fieldName(a.fieldKey)}」` : a.reason));
    const nccCents = vous.length ? sum(vous.map(v => (v.allocationCents != null ? v.allocationCents : v.debitCents))) : null;
    // 链路节点判定（2026-12-08，口径对齐 2.1 vouchers.html#chainCell）+ 节点文案
    const allSkip = s.statusView.exempt;
    const keptOf = inv => (inv.yishuiLines || []).filter(l => l.dedupe === 'kept');
    const ysSubmittedOf = inv => { const ls = keptOf(inv); return ls.length > 0 && ls.every(l => YS_SUBMITTED.includes(String(l.operateStatus || ''))); };
    const ysWbOf = inv => {
      const iv = m.ivrByInv.get(inv.id);
      if (!iv) return null;                                  // 没有凭证 → 回写还没到，不能算完成
      const want = `${iv.fiscal_year}-${String(iv.period).padStart(2, '0')}`;
      const ls = keptOf(inv);
      if (!ls.length) return false;
      return ls.every(l => String(l.bookPeriod || '') === want && String(l.bookNo || '').trim() === String(iv.voucher_no));
    };
    const invRel = checks.get('invoice_relation'); const invDed = checks.get('deduction_confirmed');
    const invSkip = allSkip || !!(invRel && invRel.detail && invRel.detail.skipped);
    const invDone = !!(invRel && invRel.ok && invDed && invDed.ok);
    const ysDoneCount = invs.filter(ysSubmittedOf).length;
    const ysAllSubmitted = invs.length > 0 && ysDoneCount === invs.length;
    const wbFlags = invs.map(ysWbOf);                        // null=无凭证 / true=已回写 / false=未回写
    const wbDoneCount = wbFlags.filter(x => x === true).length;
    // 无任何凭证关联 → 回写根本没到（未开始），不因「易税已提交」而提前显示进行中
    const wbState = invs.length === 0 ? 'todo' : (wbFlags.every(x => x === null) ? 'todo' : (!ysAllSubmitted ? 'todo' : (wbDoneCount === invs.length ? 'done' : 'current')));
    const steps = m.board.chainSteps.map(st => {
      if (st.key === 'oa') return { key: 'oa', label: st.label, state: amount.notRequired ? 'skip' : (amount.ok ? 'done' : 'blocked'), amountCents: amount.amountCents == null ? null : amount.amountCents, status: (statusMeta[s.status] || {}).label || s.status, source: amount.ok && !amount.notRequired ? amountSourceText(amount) : (amount.reason || '') };
      if (st.key === 'invoice') return { key: 'invoice', label: st.label, state: invSkip ? 'skip' : (invs.length === 0 ? 'todo' : (invDone ? 'done' : 'current')), amountCents: invs.length ? sum(invs.map(i => i.totalCents)) : null, status: `${invs.length} 张`, source: '本地发票 / OA 附件 / 易税' };
      if (st.key === 'ncc') return { key: 'ncc', label: st.label, state: vous.some(v => v.balance.blocked) ? 'blocked' : (vous.length ? 'done' : (checks.get('voucher_bound') && checks.get('voucher_bound').ok ? 'done' : 'todo')), amountCents: nccCents, status: `${vous.length} 张凭证`, source: 'NCC 凭证（占用额优先）' };
      if (st.key === 'yishui') return { key: 'yishui', label: st.label, state: invSkip ? 'skip' : (invs.length === 0 ? 'todo' : (ysAllSubmitted ? 'done' : 'current')), amountCents: ysAll.length ? sum(ysAll.map(l => l.amountTaxCents)) : null, status: invs.length ? `${ysDoneCount}/${invs.length} 张已提交` : '', source: '易税 operate_status（10/15/20=已提交）' };
      return { key: st.key, label: st.label, state: invSkip ? 'skip' : wbState, amountCents: null, status: invs.length === 0 ? '' : (wbFlags.every(x => x === null) ? '待凭证写入 NCC' : `已回写 ${wbDoneCount}/${invs.length} 张`), source: '易税 book_period / book_no' };
    });
    // 免流程单据的金额与来源仍可查，节点不再提示办理。已闭环单据的历史异常不能推定为成功。
    if (s.statusView.terminal) for (const step of steps) {
      if (allSkip) step.state = 'skip';
      else if (step.state === 'blocked') step.state = 'unknown';
    }
    // 三方对比（P4 修订 11-26）：合计行严格比对 + 按业务键对齐（票号 → 费用项目/科目映射 → 未对齐），不按金额排序硬对齐
    const oaCmp = amount;   // 与规则层 / 读模型同一结果（oa-amount.json），不另算
    const mapCfg = ALIGN.mapping; const oaItemMap = mapCfg.oaCostItem || {};
    const oaItems = invs.map(i => ({ ticket: i.invoiceNo, costKey: i.costItem ? (oaItemMap[String(i.costItem).trim()] || null) : null, cents: Number(i.totalCents) || 0,
      label: `OA 附件票${i.costItem ? '｜费用项目 ' + String(i.costItem).trim() : ''}` }));
    const exRoles = new Set(mapCfg.excludeRoles || []);
    const nccItems = []; vous.forEach(v => v.lines.forEach(l => {
      if (!Number(l.debitCents)) return;
      const role = N.subjectRole.roleOf({ subject_code: l.subjectCode, subject_path: l.subjectPath }, R);
      if (exRoles.has(role)) return;
      const text = (ALIGN.ticket.nccTextFields || []).map(k => (k === 'summary' ? l.summary : (k === 'aux_json' ? l.auxJson : ''))).filter(Boolean).join(' ');
      nccItems.push({ text, role, voucherId: v.id, costKey: costNameOf(l.subjectCode), cents: Number(l.debitCents), label: `${l.subjectName || l.subjectCode || ''}${l.summary ? '｜' + l.summary : ''}` });
    }));
    const ysItems = ysAll.map(l => ({ ticket: l.invNo || l.keepNo || null, costKey: l.costTypeName || null, cents: Number(l.amountTaxCents) || 0,
      label: `${l.costTypeName || '费用类型未回写'} · 记账 ${l.bookPeriod || '--'}/${l.bookNo || '--'}` }));
    const cmp = alignThreeWay({
      oaTotal: oaCmp.ok ? oaCmp.amountCents : null,
      nccTotal: nccItems.length ? sum(nccItems.map(x => x.cents)) : null,
      yishuiTotal: ysItems.length ? sum(ysItems.map(x => x.cents)) : null,
      oa: oaItems, ncc: nccItems, yishui: ysItems,
      unalignedExtra: ysTies.map(l => ({ side: 'yishui', key: 'tie' + l.id, cents: l.amountTaxCents, label: `${l.invNo || l.keepNo || ''} ${l.bookPeriod || ''}/${l.bookNo || ''}`.trim(), note: '同一易税记录多次抓取且抓取时间并列，无法判定最新一份（F-285 修订：转人工），不计入合计' })),
    }, { groups: ALIGN.groups, taxRoles: mapCfg.taxRoles, minTicketLength: ALIGN.ticket.minLength, ambiguous: mapCfg.ambiguousNames });
    const notes = [];
    if (oaCmp.ok) notes.push(oaCmp.fieldKey ? `OA 合计取${oaCmp.reason}「${fieldName(oaCmp.fieldKey)}」（标题无金额，按配置的表单字段优先级）` : `OA 合计取${oaCmp.reason}（与规则层同一口径）`);
    else if (oaCmp.reason) notes.push(`OA 合计：${oaCmp.reason}`);
    if (dd.stale.length) notes.push(`易税明细同一记录多次抓取 ${dd.stale.length} 行已按抓取时间取最新去重（F-285 修订）`);
    if (dd.ties.length) notes.push(`易税去重并列 ${ysTies.length} 行待人工，未计入合计`);
    const total = cmp.total; const rows = cmp.rows;
    // 阻断原因 + 裁决/fact
    const myObj = new Set([`oa:${id}`, ...invs.map(i => `invoice:${i.id}`), ...vous.map(v => `voucher:${v.id}`)]);
    const blockers = [];
    if (!s.statusView.terminal) {
      // 全局发票原因仍服务于其他关联单据，不能重新挂到已终结的本单。
      for (const [key, mp] of m.reasons) {
        const hits = [...mp.values()].filter(i => myObj.has(`${i.objectType}:${i.objectId}`));
        if (!hits.length) continue;
        const meta = reasonMeta(m, key);
        blockers.push({ key, label: meta.label, column: meta.column, grey: !!meta.grey, desc: meta.desc || null, refs: meta.refs || [], details: hits.map(h => ({ objectType: h.objectType, objectId: h.objectId, docNo: h.docNo, reason: h.reason })) });
      }
      for (const c of (s.closure && s.closure.checks) || []) if (!c.ok && c.blocking !== false && !(c.detail && c.detail.skipped)) blockers.push({ key: 'closure:' + c.key, label: `未满足：${c.label}`, column: 'wait', desc: null, refs: [], details: [] });
    }
    // 2026-12-16：外部写操作记录改读 outbox（v3_external_write，唯一真相；writeback_log 是 2.1 起就从未写入的死表）。
    // 只挂与本单相关的对象：本单草稿(ncc voucher.insert) + 易税行（keep_no=单据号 → source_invoice_id = outbox.object_id）。
    const TARGET_NAME = { ncc: 'NCC 用友', yishui: '易税平台', oa: 'OA' };
    const ACT_LABEL = { 'voucher.insert': '写入 NCC 凭证', bookKeep: '易税提交/回写（bookKeep）', deduction: '易税计算抵扣额', accept: '易税验收', collect: '易税采集', rewrite: '易税改票重提（rewrite）', cancelSubmit: '取消提交', acceptCancel: '取消验收', acceptAccept: '验收确认' };
    const ST_META = { verified: ['成功', 'ok'], failed: ['失败', 'danger'], rejected: ['被拒绝', 'danger'], compensated: ['已补偿', 'warn'], writing: ['写入中', 'warn'], write_unknown: ['结果未知', 'warn'], pending: ['待写', 'warn'], 'dry-run': ['预览', 'muted'] };
    const outboxRows = [];
    const draftNos = db.prepare(`SELECT draft_no FROM voucher_draft WHERE oa_id=? UNION SELECT v.draft_no FROM voucher_draft v, json_each(v.oa_ids) je WHERE je.value=?`).all(id, id).map(x => x.draft_no).filter(Boolean);
    if (draftNos.length) {
      const ph = draftNos.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT id, target, action, object_type, object_id, status, created_at, sent_at, updated_at, local_error, reason FROM v3_external_write WHERE object_type='voucher_draft' AND object_id IN (${ph}) ORDER BY id`).all(...draftNos)) outboxRows.push(r);
    }
    const ysSids = db.prepare(`SELECT DISTINCT source_invoice_id AS sid FROM yishui_invoice_line WHERE keep_no=? AND source_invoice_id IS NOT NULL AND source_invoice_id<>''`).all(d.doc_no).map(x => String(x.sid));
    if (ysSids.length) {
      const ph = ysSids.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT id, target, action, object_type, object_id, status, created_at, sent_at, updated_at, local_error, reason FROM v3_external_write WHERE object_type='yishui_line' AND object_id IN (${ph}) ORDER BY id`).all(...ysSids)) outboxRows.push(r);
    }
    const events = outboxRows.map(r => {
      const st = ST_META[r.status] || [r.status, 'muted'];
      return { id: r.id, at: r.sent_at || r.updated_at || r.created_at, target: r.target, targetName: TARGET_NAME[r.target] || r.target,
        action: r.action, actionLabel: ACT_LABEL[r.action] || ACT_LABEL[String(r.action || '').replace(/^step\./, '')] || r.action,
        objectType: r.object_type, objectId: r.object_id, status: r.status, statusLabel: st[0], tone: st[1],
        note: (r.local_error || r.reason || '').toString().slice(0, 160) || null };
    }).sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id - b.id);
    return { ok: true, data: {
      events,
      oa: { id: d.id, docNo: d.doc_no, title: d.title, applicant: d.applicant, department: d.department, project: d.project, projectLabel: m.bookLabel(d.project), processType: d.process_type, completedAt: d.completed_at, businessDate: d.business_date, amountCents: amount.amountCents, amountSource: amount.source || null },
      status: s.status, statusView: s.statusView, statusLabel: (statusMeta[s.status] || {}).label || s.status, severity: (statusMeta[s.status] || {}).severity || 'muted', nextAction: s.nextAction,
      steps, compare: { columns: ['oa', 'ncc', 'yishui'], total, rows, groups: cmp.groups, notes, toleranceCents: cfg.app.thresholds.amountToleranceCents, unit: 'cents',
        dedupe: { kept: dd.kept.length, stale: dd.stale.length, ties: ysTies.length }, oaAmountField: oaCmp.ok ? oaCmp.fieldKey || oaCmp.source : null },
      invoices: invs, vouchers: vous, blockers, exceptions: s.exceptions, rawExceptions: s.rawExceptions, builtAt: m.builtAt,
    } };
  }

  /**
   * 2026-12-25 用户裁决：单据详情「主要信息 + OA 表单」（按 oa-flow-layout.json 各流程类型字段表组装）。
   *   非账务类流程（documentTypes：合同评审/经办人甲/其他）详情不再显示凭证草稿/挂票/处理进度，只给主要信息 + OA 表单主要字段；
   *   账务类流程详情顶部也给该类型的主要信息（报销类型/事由/对方单位/开票金额…），凭证链照旧。
   *   OA 字段按 rank 去重（显示值(3) > 普通文本(1) > PK/未确定/不需映射(0)），口径与 OA 列表取字段值一致。
   */
  function docForm(q, oaId) {
    const id = Number(oaId); const m = M(q); const d = m.docById.get(id);
    if (!d) return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: '单据不存在' } } };
    const L = R.oaFlowLayout;
    const pt = d.process_type;
    const docTypes = new Set((L.documentTypes || []).map(String));
    const flowKind = docTypes.has(pt) ? 'document' : 'accounting';
    const cleanLabel = s => String(s || '').replace(/[（(]\s*(显示值|不需映射)\s*[)）]/g, '').trim(); // hardcode-guard: allow OA 表单字段名「(显示值)/(不需映射)」清洗，与既有 queries/workbench.js 字段去重口径一致（展示层）
    const VAL_PK = /^[0-9a-f]{32}$/i;
    const VAL_UNK = new RegExp((R.processClassify.counterparty || {}).unknownValuePattern || '未确定|未确认|待定');
    const rows = db.prepare('SELECT field_key, field_name, field_value FROM v3_oa_document_field WHERE oa_id=? AND field_key IS NOT NULL ORDER BY id').all(id);
    const ranked = []; const idx = new Map();
    for (const r of rows) {
      const v = String(r.field_value == null ? '' : r.field_value).trim();
      if (!v) continue;
      const nm = String(r.field_name || '');
      let rk = 1;
      if (/\(显示值\)/.test(nm)) rk = 3;
      else if (VAL_PK.test(v) || VAL_UNK.test(v) || /不需映射/.test(nm)) rk = 0;
      if (!idx.has(r.field_key)) { idx.set(r.field_key, ranked.length); ranked.push({ key: r.field_key, label: cleanLabel(nm) || r.field_key, value: v, rank: rk }); }
      else { const i = idx.get(r.field_key); if (rk > ranked[i].rank) { ranked[i].value = v; ranked[i].label = cleanLabel(nm) || ranked[i].label; ranked[i].rank = rk; } }
    }
    const flat = {}; for (const f of ranked) flat[f.key] = f.value;
    const s = m.docState.get(id) || {};
    const amount = s.amount || {};
    const seller = (m.invByOa.get(id) || []).map(r => (m.invById.get(r.id) || r).seller_name).find(Boolean) || null;
    const wbQ = require('../../app/queries/workbench');
    const repoLike = { all: (sql, args) => db.prepare(sql).all(...(args || [])), get: (sql, args) => db.prepare(sql).get(...(args || [])) };
    const billing = (wbQ.billingBuyerMap(repoLike, R, [id], { [id]: flat }) || {})[id] || null;
    const counterparty = N.processClassify.counterpartyOf({ title: d.title, processType: pt }, flat, R, seller, billing) || null;
    const hideAmount = N.processClassify.displayOf(pt, d.doc_no || '', R).hideAmount;
    const pv = (key, v) => (v == null || v === '' ? null : { label: (L.summaryLabels || {})[key] || key, value: String(v) });
    const summary = [];
    for (const f of (L.summaryFields[pt] || [])) {
      if (f.startsWith('@')) {
        let v = null;
        if (f === '@flowType') v = (R.processTypes.types[pt] || {}).name || pt;
        else if (f === '@counterparty') v = counterparty;
        else if (f === '@amountCents') v = amount.ok && !hideAmount && amount.amountCents != null ? yuanText(amount.amountCents) : null;
        else if (f === '@applicant') v = d.applicant;
        else if (f === '@completedAt') v = d.completed_at ? String(d.completed_at).slice(0, 10) : (d.business_date ? String(d.business_date).slice(0, 10) : null);
        const it = pv(f, v); if (it) summary.push(it);
      } else {
        const hit = idx.has(f) ? ranked[idx.get(f)] : null;
        if (hit && hit.rank > 0) summary.push({ label: hit.label, value: hit.value });
      }
    }
    const hide = new Set((L.formHideKeys || []).map(String));
    const fields = flowKind === 'document'
      ? ranked.filter(f => f.rank > 0 && !hide.has(f.key)).slice(0, Number(L.formMaxFields) || 40).map(f => ({ label: f.label, value: f.value }))
      : [];
    return { ok: true, data: {
      oa: { id: d.id, docNo: d.doc_no, title: d.title, processType: pt, processLabel: (R.processTypes.types[pt] || {}).name || pt,
        applicant: d.applicant || null, department: d.department || null, project: d.project || null, projectLabel: m.bookLabel(d.project),
        completedAt: d.completed_at || null, businessDate: d.business_date || null, amountCents: amount.ok ? amount.amountCents : null, counterparty },
      flowKind, summary, fields,
    } };
  }

  function closingChecklist(q) {
    const m = M(q); const period = q.get('period') || null;
    const steps = m.board.closingChecklist.steps;
    const needsNcc = steps.some(s => Array.isArray(s.ncc) && s.ncc.length);
    let cq = null;
    if (needsNcc) { try { cq = require('../../app/queries/closing'); } catch (e) { cq = null; } }
    const books = cfg.books.books.map(b => {
      const sc = { book: b.key, period };
      const ds = docsIn(m, sc);
      // NCC 账务侧（SKILL 终验/体检口径）：按期间从 closing.checks 取未处理项；
      // 「全部期间」时汇总该账簿所有有余额期间（每项带 period，便于核对）。
      let nccItems = [], nccNa = false;
      if (needsNcc) {
        if (!cq) nccNa = true;
        else {
          const ps = period ? [period] : cq.periods(b.key);
          let hit = 0;
          for (const p of ps) {
            const r = cq.checks(b.key, p);
            if (!r || r.empty) continue;
            hit++;
            for (const it of r.items) if (!(it.state && it.state.done)) nccItems.push({ ...it, period: p });
          }
          nccNa = hit === 0;
        }
      }
      const nccMatch = (s, k) => {
        const inc = (s.ncc || []).some(p => k === p || k.startsWith(p));
        const exc = (s.nccExclude || []).some(p => k === p || k.startsWith(p));
        return inc && !exc;
      };
      const st = steps.map(s => {
        if (Array.isArray(s.ncc) && s.ncc.length) {
          if (nccNa) return { key: s.key, label: s.label, stuck: 0, notes: 0, na: true, done: true, tone: 'ok', link: null };
          const hit = nccItems.filter(it => nccMatch(s, it.key));
          const blk = hit.filter(it => it.severity !== 'info');
          const inf = hit.filter(it => it.severity === 'info');
          const stuck = blk.length;
          const query = { tab: 'board', book: b.key }; if (period) query.period = period;
          return { key: s.key, label: s.label, stuck, notes: inf.length, na: false, done: stuck === 0,
            tone: stuck === 0 ? 'ok' : (blk.some(it => it.severity === 'error') ? 'danger' : 'warn'),
            link: { page: 'closing', query } };
        }
        let stuck = 0; let decide = false;
        for (const r of s.reasons || []) { const n = stuckItems(m, r, sc).length; stuck += n; if (n && reasonMeta(m, r).column === 'decide') decide = true; }
        if (s.statuses) stuck += ds.filter(d => s.statuses.includes(m.docState.get(d.id).status)).length;
        // 历史已审核只提示（closing-steps.json#history.advisoryChecks）：这些月份的 OA 卡单只计提示，不计阻断
        const hist = closingHistOf(b);
        let advisoryN = 0;
        if (hist && stuck) {
          if (period) advisoryN = hist.periods.includes(period) ? stuck : 0;
          else {
            for (const ap of hist.periods) {
              const sap = { book: b.key, period: ap };
              let n = 0;
              for (const r of s.reasons || []) n += stuckItems(m, r, sap).length;
              if (s.statuses) n += docsIn(m, sap).filter(d => s.statuses.includes(m.docState.get(d.id).status)).length;
              advisoryN += n;
            }
            advisoryN = Math.min(advisoryN, stuck);
          }
        }
        const realStuck = stuck - advisoryN;
        const query = { book: b.key }; if (s.reasons) { query.reason = s.reasons.join(','); query.open = '1'; } if (s.statuses) query.status = s.statuses.join(',');
        if (period) query.period = period;
        return { key: s.key, label: s.label, stuck: realStuck, notes: advisoryN, na: false, done: realStuck === 0,
          tone: realStuck === 0 ? 'ok' : (decide ? 'danger' : 'warn'),
          advisory: advisoryN > 0 && realStuck === 0 ? true : undefined,
          link: { page: 'oa', query } };
      });
      return { key: b.key, label: b.label, inScope: !!b.inScope, docCount: ds.length, doneSteps: st.filter(x => x.done).length, steps: st };
    });
    return { ok: true, data: { period, steps: steps.map(s => ({ key: s.key, label: s.label })), books, builtAt: m.builtAt } };
  }

  // ---------- 月度结转 · 单项目按月检查网格（2026-12-22 重构：合并 月结检查清单 / 账簿×期间 / 结转检查） ----------
  const nccStepMatch = (s, k) => {
    const inc = (s.ncc || []).some(p => k === p || k.startsWith(p));
    const exc = (s.nccExclude || []).some(p => k === p || k.startsWith(p));
    return inc && !exc;
  };
  // 月结历史「已审核只提示」口径（closing-steps.json#books[book].history.advisoryChecks）：
  //   这些月份的检查/卡单只作提示（info），不计阻断/提醒、不影响通过（2026-12-29 梅园裁决）
  const closingHistOf = (b) => {
    const cs = (cfg.rules || {}).closingSteps || {};
    const h = ((cs.books || {})[b.key] || {}).history;
    if (!h || h.advisoryChecks !== true) return null;
    return { periods: Array.isArray(h.closedPeriods) ? h.closedPeriods : [], note: String(h.advisoryNote || '历史月份已审核：仅提示，不阻断') };
  };
  const closingAdvisoryOf = (b, period) => {
    const h = closingHistOf(b);
    return (h && period && h.periods.includes(period)) ? h : null;
  };
  function closingGridContext(q) {
    const cq = require('../../app/queries/closing');
    const m = M(q);
    const book = q.get('book') || q.get('project') || null;
    const b = cfg.books.books.find(x => x.key === book);
    if (!b) return { error: { status: 400, body: { ok: false, error: { code: 'PARAM_INVALID', message: '缺少或未知账簿 book' } } } };
    return { cq, m, b };
  }
  /** OA 步骤：该账簿该期间卡住的单据（去重，附卡住原因） */
  function oaStepDocs(m, s, sc) {
    const rows = []; const seen = new Set();
    const push = (oaId, reason) => {
      const id = Number(oaId); if (seen.has(id)) return; seen.add(id);
      const d = m.docById.get(id); const st = m.docState.get(id);
      if (!d) return;
      rows.push({
        oaId: d.id, docNo: d.doc_no || '', title: d.title || '',
        month: m.monthOf(d.business_date || d.completed_at), amountCents: Number(d.amount_cents) || 0,
        status: (statusMeta[st && st.status] || {}).label || (st && st.status) || '', reason: reason || '',
      });
    };
    for (const key of (s.reasons || [])) {
      const meta = reasonMeta(m, key);
      for (const it of stuckItems(m, key, sc)) for (const id of openDocIdsOf(m, it, sc)) push(id, meta.label || key);
    }
    if (s.statuses) for (const d of docsIn(m, sc)) {
      const st = m.docState.get(d.id);
      if (st && s.statuses.includes(st.status)) push(d.id, (statusMeta[st.status] || {}).label || st.status);
    }
    return rows;
  }
  function closingStepCell(m, cq, b, s, period, nccRes) {
    if (Array.isArray(s.ncc) && s.ncc.length) {
      const r = nccRes || cq.checks(b.key, period);
      if (!r || r.empty) return { done: true, na: true, stuck: 0, notes: 0, error: 0, warn: 0, info: 0, tone: 'ok' };
      const items = (r.items || []).filter(it => nccStepMatch(s, it.key));
      const open = items.filter(it => !(it.state && it.state.done));
      const blk = open.filter(it => it.severity !== 'info');
      const inf = open.filter(it => it.severity === 'info');
      const error = blk.filter(it => it.severity === 'error').length;
      const warn = blk.filter(it => it.severity === 'warn').length;
      return { done: blk.length === 0, na: false, stuck: blk.length, notes: inf.length, error, warn, info: inf.length, tone: blk.length ? (error ? 'danger' : 'warn') : 'ok' };
    }
    const sc = { book: b.key, period };
    const docs = oaStepDocs(m, s, sc);
    const stuck = docs.length;
    const decide = (s.reasons || []).some(k => reasonMeta(m, k).column === 'decide');
    const adv = stuck ? closingAdvisoryOf(b, period) : null;
    if (adv) return { done: true, na: false, stuck: 0, notes: stuck, error: 0, warn: 0, info: stuck, tone: 'info', advisory: true, advisoryNote: adv.note };
    return { done: stuck === 0, na: false, stuck, notes: 0, error: decide ? stuck : 0, warn: decide ? 0 : stuck, info: 0, tone: stuck ? (decide ? 'danger' : 'warn') : 'ok' };
  }
  function closingGrid(q) {
    const ctx0 = closingGridContext(q); if (ctx0.error) return ctx0.error;
    const { cq, m, b } = ctx0;
    const steps = m.board.closingChecklist.steps;
    const ps = cq.periods(b.key).slice().sort();
    const cells = {}; const summary = {};
    for (const p of ps) {
      const c = {}; let doneSteps = 0, error = 0, warn = 0, info = 0;
      const res = cq.checks(b.key, p);
      for (const s of steps) {
        const cell = closingStepCell(m, cq, b, s, p, res);
        c[s.key] = cell;
        if (cell.done) doneSteps++;
        error += cell.error; warn += cell.warn; info += cell.info;
      }
      cells[p] = c;
      summary[p] = { doneSteps, totalSteps: steps.length, error, warn, info, pass: error === 0 && warn === 0 };
    }
    const histBook = (((cfg.rules || {}).closingSteps || {}).books || {})[b.key] || {};
    const closedHist = (histBook.history && histBook.history.closedPeriods) || [];
    const advisoryHist = !!(histBook.history && histBook.history.advisoryChecks === true);
    const meta = {};
    for (const p of ps) meta[p] = { historical: closedHist.includes(p), advisory: advisoryHist && closedHist.includes(p) };
    return { ok: true, data: {
      book: b.key, label: b.label || b.key, periods: ps, meta,
      steps: steps.map(s => ({ key: s.key, label: s.label, short: s.short || s.label, kind: (Array.isArray(s.ncc) && s.ncc.length) ? 'ncc' : 'oa' })),
      cells, summary, builtAt: m.builtAt,
    } };
  }
  function closingGridCell(q) {
    const ctx0 = closingGridContext(q); if (ctx0.error) return ctx0.error;
    const { cq, m, b } = ctx0;
    const period = q.get('period') || ''; const stepKey = q.get('step') || '';
    const s = m.board.closingChecklist.steps.find(x => x.key === stepKey);
    if (!s || !/^\d{4}-\d{2}$/.test(String(period))) {
      return { status: 400, body: { ok: false, error: { code: 'PARAM_INVALID', message: '缺少 book/period/step 或 step 未知' } } };
    }
    const nccRes = (Array.isArray(s.ncc) && s.ncc.length) ? cq.checks(b.key, period) : null;
    const cell = closingStepCell(m, cq, b, s, period, nccRes);
    const adv = closingAdvisoryOf(b, period);
    const step = { key: s.key, label: s.label, short: s.short || s.label, kind: (Array.isArray(s.ncc) && s.ncc.length) ? 'ncc' : 'oa' };
    if (step.kind === 'ncc') {
      const r = nccRes;
      const items = ((r && r.items) || []).filter(it => nccStepMatch(s, it.key)).map(it => ({
        key: it.key, title: it.title || '', severity: it.severity || 'info', detail: it.detail || '', hint: it.hint || '',
        amountCents: it.amountCents == null ? null : it.amountCents, list: Array.isArray(it.list) ? it.list : null,
        advisory: !!it.advisory, advisoryNote: it.advisoryNote || null,
        done: !!(it.state && it.state.done), stateNote: (it.state && it.state.note) || null,
      })).sort((a, b2) => (Number(a.done) - Number(b2.done)) || String(a.key).localeCompare(String(b2.key)));
      return { ok: true, data: {
        book: b.key, label: b.label || b.key, period, step, cell,
        advisory: !!adv, advisoryNote: adv ? adv.note : null,
        items, openCount: items.filter(x => !x.done).length,
        link: { page: 'closing', query: { tab: 'flow', book: b.key, period } },
      } };
    }
    const sc = { book: b.key, period };
    const ds = docsIn(m, sc);
    const docs = oaStepDocs(m, s, sc).map(d => ({ ...d, month: d.month }));
    const query = { book: b.key };
    if (s.reasons) { query.reason = s.reasons.join(','); query.open = '1'; }
    if (s.statuses) query.status = s.statuses.join(',');
    query.period = period;
    return { ok: true, data: {
      book: b.key, label: b.label || b.key, period, step, cell,
      advisory: !!adv, advisoryNote: adv ? adv.note : null,
      docs, docTotal: ds.length,
      link: { page: 'oa', query },
    } };
  }

  function fact(q, fid) {
    const f = (cfg.facts || []).find(x => x.id === fid);
    if (!f) return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: `未登记的事实条目：${fid}` } } };
    return { ok: true, data: f };
  }

  // ---------- P4 修订：列表服务端分页 / 期间范围 ----------
  const lists = createLists(cfg, db, { model: M, v3items: (q, key) => { const q2 = new URLSearchParams(q); q2.set('limit', '5000'); return items(q2, key || null).data; } });
  const listOf = (q, name) => lists.list(q, name);

  /** 当月（Asia/Shanghai，UTC+8 无夏令时）'YYYY-MM' */
  const shanghaiMonth = (t = Date.now()) => new Date(t + 8 * 3600000).toISOString().slice(0, 7);
  function periods(q) {
    const book = q.get('book') || q.get('project') || null;
    const m = M(q); const now = shanghaiMonth();
    const cnt = new Map(); const bump = (p, k) => { if (!p) return; if (!cnt.has(p)) cnt.set(p, { period: p, vouchers: 0, docs: 0 }); cnt.get(p)[k]++; };
    for (const v of m.vouchersAll) if (!book || v.book === book) bump(`${v.fiscal_year}-${m.pad2(v.period)}`, 'vouchers');
    for (const d of m.docs) if (m.docState.get(d.id).inScope && (!book || d.project === book)) bump(m.monthOf(d.business_date || d.completed_at), 'docs');
    const b = book ? cfg.books.books.find(x => x.key === book) : null;
    const months = [...cnt.values()].filter(x => /^\d{4}-\d{2}$/.test(x.period)).sort((x, y) => x.period.localeCompare(y.period));
    const fy = b && Array.isArray(b.fiscalYears) && b.fiscalYears.length ? Math.min(...b.fiscalYears.map(Number)) : null;
    const from = (b && b.periodFrom) || (fy ? `${fy}-01` : (months[0] && months[0].period)) || now;
    const to = months.length ? months[months.length - 1].period : now;
    const dflt = now < from ? from : (now > to ? to : now);
    return { ok: true, data: { book, now, timeZone: 'Asia/Shanghai', range: { from, to }, default: dflt, defaultReason: dflt === now ? 'current' : (now > to ? 'after_range' : 'before_range'),
      months: months.filter(x => x.period >= from), years: [...new Set(months.map(x => x.period.slice(0, 4)))] } };
  }

  function modelInfo(q) { const m = M(q); return { ok: true, data: { builtAt: m.builtAt, ms: m.ms, counts: m.counts, reasons: Object.fromEntries([...m.reasons].map(([k, v]) => [k, v.size])) } }; }

  const ROUTES = [
    ['/api/v3/todo-board', todoBoard], ['/api/v3/reasons', reasonCards], ['/api/v3/reasons/:key/items', items], ['/api/v3/items', q => items(q, null)],
    ['/api/v3/docs/:id/chain', chain], ['/api/v3/docs/:id/form', docForm], ['/api/v3/closing-checklist', closingChecklist], ['/api/v3/closing-grid', closingGrid], ['/api/v3/closing-grid/cell', closingGridCell], ['/api/v3/facts/:id', fact], ['/api/v3/model', modelInfo],
    ['/api/v3/list/:name', listOf], ['/api/v3/periods', periods],
  ].map(([p, h]) => {
    const keys = []; const re = new RegExp('^' + p.replace(/\/:([A-Za-z]+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '$');
    return { path: p, re, keys, h };
  });

  /** @returns {null | {status:number, body:object}} */
  function handle(method, pathname, query) {
    if (method !== 'GET') return null;
    for (const r of ROUTES) {
      const mm = pathname.match(r.re); if (!mm) continue;
      let params; try { params = mm.slice(1).map(decodeURIComponent); } catch (e) { return { status: 400, body: { ok: false, error: { code: 'PARAM_INVALID', message: 'bad path' } } }; }
      const out = r.h(query, ...params);
      if (out && out.status && out.body) return out;
      return { status: 200, body: out };
    }
    return null;
  }
  const has = pathname => ROUTES.some(r => r.re.test(pathname));
  return { handle, has, paths: ROUTES.map(r => 'GET ' + r.path) };
}

module.exports = { createApi };
