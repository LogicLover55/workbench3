'use strict';
/**
 * 网关报文的数据来源（只读）：从本地库（v3_ 视图）取数，按 3.0 规则组出各外部写动作的 payload。
 * 只用只读连接、只做 SELECT；不连外部系统、不写库。拿不到的字段一律给出阻断原因，不猜。
 */
const N = require('./builders/ncc');
const YB = require('./builders/yishui');
const rules = require('../domain/rules');
const { intentHash } = require('./util');

// 2026-12-10（审计 #6）：这些状态不该再发验收 —— 15 已验收（旧成功仍成立）、18/19/20/25 认证链（动不了）。
// 15 单列：LOCKED 只管"认证态不能改"，验收在 15 是幂等 noop，不必生成条目。
const NO_ACCEPT = new Set(['15', ...YB.LOCKED]);

const pad2 = s => String(s == null ? '' : s).padStart(2, '0');
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const yuanTxt = c => (Number(c || 0) / 100).toFixed(2);

/**
 * 2026-12-15（3 处防重复拦截 ①）：草稿写入 NCC 前的「单据累计占用」拦截。
 *   同一张单据被现存凭证（未消失）占用已达单据金额（可挂余额 0）时，再写入另一张凭证就是重复记账
 *   （12 期 660 元 1 号 / 11 号重复挂 OA 765 就是这种形态）。
 *   开票流程一单两张凭证（meta.mode=invoice / source_type=invoice_oa|invoice_tax）按槽位豁免：
 *   37 号（发票）+ 38 号（应承担税金）按设计都按单据全额挂同一张单（808 实测），不能误拦。
 *   返回阻断文案数组（空 = 通过）。db 只要提供 v3_oa_voucher_relation_active / v3_oa_document 即可查。
 */
function docOverAllocBlockers(db, cfg, d, docs) {
  const R = (cfg && cfg.rules) || {};
  const tol = Number((R.closure && R.closure.toleranceCents) || 0);
  const meta = parse(d && d.meta_json, {});
  const isInvoiceSlot = (meta && meta.mode === 'invoice') || d.source_type === 'invoice_oa' || d.source_type === 'invoice_tax';
  if (isInvoiceSlot) return [];
  const out = [];
  const selfTag = `draft:${(d && d.draft_no) || ''}`;
  for (const doc of (docs || [])) {
    const amt = Number(doc && doc.amount_cents || 0);
    if (!(amt > 0)) continue;
    const row = db.prepare(`SELECT IFNULL(SUM(IFNULL(r.allocation_cents, o.amount_cents)),0) s, COUNT(*) n
        FROM v3_oa_voucher_relation_active r JOIN v3_oa_document o ON o.id = r.oa_id
       WHERE r.oa_id = ? AND IFNULL(r.matched_by,'') <> ?`).get(Number(doc.id), selfTag);
    const used = Number((row && row.s) || 0); const n = Number((row && row.n) || 0);
    if (n > 0 && used >= amt - tol) {
      out.push(`单据 ${doc.doc_no || doc.id} 金额 ${yuanTxt(amt)} 元，已被现存凭证累计占用 ${yuanTxt(used)} 元（${n} 张，可挂余额 0）：本草稿 ${(d && d.draft_no) || ''} 再写入 NCC 会重复记账，已拦截。请先核对原凭证的挂单关系，或作废本草稿`);
    }
  }
  return out;
}

function createSources(db, cfg) {
  const R = cfg.rules;
  const refs = N.createRefs(db);
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  const one = (sql, ...a) => db.prepare(sql).get(...a) || null;
  const bookByKey = k => (cfg.books.books || []).find(b => b.key === k) || null;
  const bookByProId = id => (cfg.books.books || []).find(b => String((b.yishui || {}).proId) === String(id)) || null;

  let costNodes = null; let costIds = null; let costIdsByCode = null;
  function costTypeOf(subjectCode) {
    if (!costNodes) costNodes = q("SELECT code, name FROM v3_yishui_cost_subject WHERE parent_code IS NOT NULL AND parent_code <> ''").map(n => ({ code: String(n.code), name: n.name }));
    if (!costIds) {
      costIds = new Map();
      for (const r of q("SELECT DISTINCT cost_type, cost_type_name FROM v3_yishui_invoice_line WHERE IFNULL(cost_type,'')<>'' AND IFNULL(cost_type_name,'')<>''")) {
        const k = String(r.cost_type_name).trim(); if (!costIds.has(k)) costIds.set(k, new Set()); costIds.get(k).add(String(r.cost_type));
      }
    }
    // 2026-12-10（用户第 4 条）：优先按节点 code 取易税 accountDetailCostId（v3_yishui_cost_id，
    // 由 tools/fetch_yishui_costtree.mjs 从 costtree 落库）。名称反查只作兜底 ——
    // 树里「其他」是 171(55010699)/202(55010799)/241(660299) 三个节点，按名字反查得到多个 ID，
    // 11 期 35 号（科目 5501079901）就因此被判「无唯一易税 ID」而阻断。
    if (!costIdsByCode) {
      costIdsByCode = new Map();
      try { for (const r of q('SELECT code, cost_id FROM v3_yishui_cost_id')) costIdsByCode.set(String(r.code), String(r.cost_id)); } catch (e) { /* 未迁移的库降级 */ }
    }
    const r = rules.costType.pick(String(subjectCode || ''), costNodes, R);
    if (r.status !== 'matched') return { costType: null, why: r.status === 'none' ? `科目 ${subjectCode} 对不上易税费用类型树` : `科目 ${subjectCode} 命中多个费用类型节点（F-134 转人工）` };
    const byCode = costIdsByCode.get(String(r.node.code));
    if (byCode) return { costType: byCode, name: r.node.name };
    const ids = costIds.get(String(r.node.name).trim());
    if (!ids || ids.size !== 1) return { costType: null, name: r.node.name, why: `费用类型「${r.node.name}」本地无唯一易税 ID（易税费用类型树 ID 未镜像，转人工）` };
    return { costType: [...ids][0], name: r.node.name };
  }

  /** 易税明细行（只取有源端行 ID 的；同票多行逐行处理） */
  function ysLines(invNo, proId) {
    const rows = q('SELECT * FROM v3_yishui_invoice_line WHERE inv_no=? ORDER BY fetched_at DESC, id DESC', String(invNo));
    const seen = new Set(); const out = [];
    for (const r of rows) {
      if (proId && String(r.pro_id) !== String(proId)) continue;
      const key = String(r.source_invoice_id || '') || `local:${r.id}`;
      if (seen.has(key)) continue;   // 同一源端行多次抓取：取最新一份（F-285）
      seen.add(key); out.push(r);
    }
    return out;
  }
  const snapOf = l => ({ operateStatus: l.operate_status, bookPeriod: l.book_period, bookNo: l.book_no, costType: l.cost_type, costTypeName: l.cost_type_name, deductionCents: l.deduction_cents, fetchedAt: l.fetched_at, source: '本地快照（test.db，非实时回读）' });

  /**
   * 抵扣额读取（2026-11-27 修复）：yishui_invoice_line.deduction_cents 是"deduction"动作（operation_type=yishui_deduction）
   * 直写的抵扣额，但该行可能在取消提交/重新采集后被清空重置为空；若抵扣是由 yishui_auto 批量自动完成的（见
   * v3_operation_log.operation_type='yishui_auto'），结果会回写到 invoice.deductible_cents，而不一定同步到 yishui_invoice_line 这行。
   * 若只认 yishui_invoice_line.deduction_cents（只认 yishui_deduction 来源），会误判这票"还没算抵扣额"。这里改为两种来源都认：本行有就用它，没有则回退用 invoice.deductible_cents。
   */
  const dedCentsOf = (l, inv) => (l.deduction_cents != null ? l.deduction_cents : (inv && inv.deductible_cents != null ? inv.deductible_cents : null));
  const dedSourceOf = (l, inv) => (l.deduction_cents != null ? 'yishui_deduction' : (inv && inv.deductible_cents != null ? 'yishui_auto' : null));
  const snapOfDed = (l, inv) => ({ ...snapOf(l), deductionCents: dedCentsOf(l, inv), deductionSource: dedSourceOf(l, inv) });

  /* -------- NCC：凭证草稿 → voucher.insert -------- */
  function nccInsert(draftId) {
    const d = one('SELECT * FROM v3_voucher_draft WHERE id=?', Number(draftId));
    if (!d) return { items: [], blockers: [`草稿 ${draftId} 不存在`] };
    const oaIds = parse(d.oa_ids, d.oa_id ? [d.oa_id] : []);
    const docs = oaIds.length ? q(`SELECT id, doc_no, title, applicant, amount_cents FROM v3_oa_document WHERE id IN (${oaIds.map(() => '?').join(',')})`, ...oaIds) : [];
    const r = N.specFromDraft(d, { cfg, refs, docs });
    const extra = [];
    if (!['draft', 'exported'].includes(d.status)) extra.push(`草稿状态 ${d.status}（${d.status === 'entered' ? '已写入 NCC' : '不可写'}），网关不会再次写入；此处仅演示报文`);
    // 2026-12-15（3 处防重复拦截 ①）：单据已被现存凭证挂满时，草稿写入前拦截（开票双凭证按槽位豁免）
    extra.push(...docOverAllocBlockers(db, cfg, d, docs));
    // 2026-12-22 月结办理门禁：月结草稿写入前再查（锁/顺序/上期/成对/待刷新等），防绕过页面直接提交
    if (String(d.source_type || '').startsWith('closing_')) {
      try { extra.push(...require('../localwrite/closing_flow').writeGate(d)); }
      catch (e) { extra.push('月结门禁检查失败：' + (e.message || String(e))); }
    }
    return { items: [{ target: 'ncc', action: 'voucher.insert', label: `${d.draft_no} ${d.summary || ''}`.trim(), payload: { spec: r.spec }, preBlockers: [...r.blockers, ...extra], warnings: r.warnings, local: { status: d.status, nccPk: d.ncc_pk_voucher, nccNum: d.ncc_num } }], blockers: [] };
  }

  /* -------- 易税：凭证 → bookKeep（回写/提交），必要时先 deduction -------- */
  function voucherInvoices(vid) {
    return q(`SELECT i.id, i.invoice_no, i.invoice_type, i.amount_cents, i.tax_cents, i.total_cents, i.deductible_cents, i.yishui_id FROM v3_invoice_voucher_relation_active r JOIN v3_invoice i ON i.id=r.invoice_id WHERE r.voucher_id=? ORDER BY i.id`, Number(vid));
  }
  /**
   * 每张票自己的记账科目。2026-12-10（用户第 7 条「提交易税后税目比对不一致」）统一为同序，
   * 与读模型 yishuiActionService#subjectByInvoiceNo **完全同序**（两条口径分叉正是反复出事的根因）：
   *   ① 草稿分录 invoiceIds（精确到票；科目必须在该凭证真实记账的成本科目里，否则视为草稿过期）
   *   ② 凭证唯一成本科目（记账事实，无歧义）
   *   ③ 凭证多成本科目 → 按金额把票对到分录行（只认唯一命中；含「价税合计 − 抵扣额」口径）
   *   ③c 还没有草稿的老凭证 → 按单据净额对行（占用额 − 该单在本凭证的票的抵扣合计）
   *   ④ 多行不同科目命中 / 同额多票共占一行 → 不猜，交调用方报「定不了费用类型」转人工
   * 单据模板在这里没有位置：它只是「打算记什么」，人在 NCC 改过科目就对不上
   * （08 期 18 号就是被模板的「材料费」改错的）。
   */
  function subjectPlan(vid) {
    const byInv = new Map();
    for (const dr of q("SELECT d.lines_json FROM v3_voucher_bind_active b JOIN v3_voucher_draft d ON d.id=b.draft_id WHERE b.voucher_id=?", Number(vid))) {
      for (const l of parse(dr.lines_json, [])) for (const iid of l.invoiceIds || []) if (l.side === 'debit' && !byInv.has(Number(iid))) byInv.set(Number(iid), { subjectCode: String(l.subjectCode), from: '草稿分录' });
    }
    const costs = [];
    const costLines = [];
    for (const l of q('SELECT subject_code, subject_path, debit_cents FROM v3_ncc_voucher_line_active WHERE voucher_id=? AND debit_cents<>0 ORDER BY line_no', Number(vid))) {
      if (rules.subjectRole.roleOf(l, R) !== 'cost') continue;
      const c = String(l.subject_code || ''); if (!c) continue;
      if (!costs.includes(c)) costs.push(c);
      costLines.push({ code: c, cents: Number(l.debit_cents) || 0 });
    }
    const invs = voucherInvoices(vid);
    // 草稿分录只提供「这张票记在哪一行」，科目仍以凭证为准：草稿科目不在凭证真实记账的成本科目里，
    // 说明草稿已过期（人在 NCC 里改过科目，草稿不会自动跟着变），弃用后交给唯一成本科目/金额匹配。
    const costSet = new Set(costs.map(String));
    for (const [id, v] of [...byInv]) {
      if (v.from === '草稿分录' && !costSet.has(String(v.subjectCode))) byInv.delete(id);
    }
    if (costs.length === 1) {
      for (const inv of invs) if (!byInv.has(Number(inv.id))) byInv.set(Number(inv.id), { subjectCode: costs[0], from: '凭证唯一成本科目' });
    } else if (costs.length > 1) {
      // 同额多票整组放弃（与读模型 yishuiActionService ③b 逐字同口径）：
      // 07-35 雨衣 260 与液化气 260 同额、分录只有一行「食堂费用 26000」，
      // 逐票贪心会把雨衣挂串到食堂费用。金额无法区分同额票，只采用「该行只被这一张票命中」的对应。
      const cand = new Map();
      for (const inv of invs) {
        if (byInv.has(Number(inv.id))) continue;
        const amt = Number(inv.amount_cents) || 0;
        const tot = Number(inv.total_cents) || 0;
        // 第三种口径：价税合计 − 本票抵扣额（个人支付报销单逐票一行的记法，抵扣≠税额时前两种对不上）
        const net = tot - (Number(inv.deductible_cents) || 0);
        const hits = costLines.map((l, i) => ({ l, i })).filter(x => x.l.cents !== 0
          && (x.l.cents === amt || x.l.cents === tot || (net !== 0 && x.l.cents === net)));
        const uniq = [...new Set(hits.map(x => x.l.code))];
        if (uniq.length === 1) cand.set(Number(inv.id), { idxs: hits.map(x => x.i), code: uniq[0] });
      }
      const usedBy = new Map();
      for (const v of cand.values()) for (const i of v.idxs) usedBy.set(i, (usedBy.get(i) || 0) + 1);
      for (const [id, v] of cand) {
        if (!v.idxs.every(i => usedBy.get(i) === 1)) continue;
        byInv.set(id, { subjectCode: v.code, from: '按金额匹配分录行' });
      }

      // 按单据净额（与读模型 ③c 同口径）：老凭证没有草稿时，分录行就是「一个单据一行」，
      // 行金额 = 该单占用额 − 该单在本凭证的票的抵扣合计。命中行科目唯一、一行只给一个单据才采用。
      const vIds = new Set(invs.map(i => Number(i.id)));
      const docRows = q(`SELECT o.id AS oa_id, o.amount_cents, r.allocation_cents
        FROM v3_oa_voucher_relation_active r JOIN v3_oa_document o ON o.id=r.oa_id WHERE r.voucher_id=? ORDER BY o.id`, Number(vid));
      const claims = [];
      for (const d of docRows) {
        const docInvs = q(`SELECT i.id, i.invoice_no, i.deductible_cents
          FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id WHERE r.oa_id=?`, Number(d.oa_id))
          .filter(i => vIds.has(Number(i.id)));
        if (!docInvs.length) continue;
        const mine = docInvs.filter(i => !byInv.has(Number(i.id)));
        if (!mine.length) continue;
        const ded = docInvs.reduce((s, i) => s + (Number(i.deductible_cents) || 0), 0);
        const base = Number(d.allocation_cents == null ? d.amount_cents : d.allocation_cents) || 0;
        const net = base - ded;
        if (!net) continue;
        const hits = costLines.map((l, i) => ({ l, i })).filter(x => x.l.cents !== 0 && x.l.cents === net);
        const uniq = [...new Set(hits.map(x => x.l.code))];
        if (uniq.length !== 1) continue;
        claims.push({ code: uniq[0], idxs: hits.map(x => x.i), ids: mine.map(i => Number(i.id)) });
      }
      const claimed = new Map();
      for (const c of claims) for (const i of c.idxs) claimed.set(i, (claimed.get(i) || 0) + 1);
      for (const c of claims) {
        if (!c.idxs.every(i => claimed.get(i) === 1)) continue;
        for (const id of c.ids) if (!byInv.has(id)) byInv.set(id, { subjectCode: c.code, from: '按单据净额' });
      }
    }
    return { byInv, costs };
  }

  /**
   * 凭证 → 易税回写。2026-12-10（用户口径）：`withAccept=true` 时，回写到位后**链式验收**：
   *   ① 真正执行 bookKeep 的行 → 后面接一条 accept（网关按 items 顺序逐条提交，写前回读确认状态=10 才发）
   *   ② 已回写到目标期间号、状态仍是 10 的 noop 行 → 直接改成 accept（否则"回写已是绿色但没验收"，点回写永远 noop）
   * 状态已是 15/20 的不生成验收；提交易税（onlyUnsubmitted）不传 withAccept，仍是提交+回写两步。
   */
  // 2026-12-14（用户第 3 条）：ignoreOwnerClash —— 只由「重新回写」里**明确勾选**"易税指向的另一张凭证与本票无关"时传 true。
  //   F-382 是启发式检测（易税现值恰好等于同期间另一张现存凭证的号 ⇒ 疑似改挂），无法区分两种真实情况：
  //     ① 发票真被改挂到那张凭证（必须人工处理，不能自动改回）；
  //     ② 本凭证在 NCC 里被重排过号，易税里留着旧号，而旧号恰好被另一张凭证占用（本票与该凭证无关）。
  //   ②只有人知道。所以默认仍阻断，勾选确认后放行到正常路径（照常生成指向本凭证现号的 payload），
  //   并把这条冲突写成 warning 随结果返回，留痕。
  function yishuiWriteback(vid, { onlyUnsubmitted = false, withAccept = false, forceTarget = false, ignoreOwnerClash = false } = {}) {
    const v = one('SELECT * FROM v3_ncc_voucher_active WHERE id=?', Number(vid));
    if (!v) return { items: [], blockers: [`凭证 ${vid} 不存在或已消失（vanished）`] };
    const book = bookByKey(v.book);
    if (!book || !book.yishui || !book.yishui.proId) return { items: [], blockers: [`账簁 ${v.book} 没配易税项目`] };
    const target = { bookPeriod: `${v.fiscal_year}-${pad2(v.period)}`, bookNo: String(v.voucher_no) };
    // F-378 + 号段映射（2026-12-15）：NCC 凭证号写入后可能被重排（同期间后续凭证插入/删除导致 voucher_no 变化）。
    //   历史表 v3_ncc_voucher_history 记了本凭证主键用过的每一个号（旧号→新号映射）。
    //   易税明细行若记的是本凭证的历史号（命中 pk_voucher），说明已经回写到位、属「重排碰撞」，不再重复提交。
    const NM = rules.voucherNumberMap;
    const histRows = q('SELECT period, voucher_no, seen_at FROM v3_ncc_voucher_history WHERE pk_voucher=? ORDER BY seen_at, id', v.pk_voucher);
    const histNos = NM.historyList(histRows.map(h => ({ bookPeriod: `${v.fiscal_year}-${pad2(h.period)}`, bookNo: String(h.voucher_no) })));
    const histMove = NM.transitions(histRows.map(h => ({ period: pad2(h.period), voucher_no: String(h.voucher_no), seen_at: h.seen_at })),
      { period: pad2(v.period), bookNo: String(v.voucher_no) });
    const matchesHistory = (bp, bn) => histNos.some(h => h.bookPeriod === bp && h.bookNo === String(bn == null ? '' : bn).trim());
    // 展示/分流用「历史旧号」：history 表在同步时也会记下现号快照，这里剔除与现号相同的那条，
    // 否则提示文案会出现「现号 36，历史号也是 36」的自相矛盾。
    const histOld = histNos.filter(h => !(h.bookPeriod === target.bookPeriod && h.bookNo === target.bookNo));
    const histTxt = histOld.length
      ? histOld.map(h => (h.bookPeriod === target.bookPeriod ? `第${h.bookNo}号` : `${h.bookPeriod}第${h.bookNo}号`)).join('、')
      : '无';
    const moveTxt = histMove.length ? `，号段 ${histMove.map(x => `${x.from}→${x.to}`).join('、')}` : '';
    // F-382 检测：易税现值若不属于本凭证的现号/历史号，反查它在 NCC 里实际对应哪张凭证。
    // 2026-12-15（F-382 分流）：能查到另一张现存凭证时不再一律断言「本地关联过时」——
    //   由 voucherNumberMap.classify 定性为 other_owner（号写错 or 票改挂，两种可能都列给人选）；
    //   own_history（重排碰撞）走 F-378 noop 放行留痕；vacant（号空闲）照常生成指向现号的回写。
    const findRealVoucher = (bp, bn) => {
      if (!bp || bn == null || String(bn).trim() === '') return null;
      const [fy, per] = String(bp).split('-');
      if (!fy || !per) return null;
      return one('SELECT id, pk_voucher, book, voucher_no, voucher_date, summary FROM v3_ncc_voucher_active WHERE book=? AND fiscal_year=? AND period=? AND voucher_no=?', v.book, Number(fy), per, Number(String(bn).trim()));
    };
    const invs = voucherInvoices(vid);
    if (!invs.length) return { items: [], blockers: ['本凭证没有关联发票，无需回写'], target };
    const plan = subjectPlan(vid);
    const S = (R.yishuiStatus.submitted || []).map(String);
    const items = [];
    // ignoreOwnerClash 放行的 F-382 情形记在这里，随结果返回留痕（不静默放行）
    const warnClashes = [];
    for (const inv of invs) {
      const lines = ysLines(inv.invoice_no, book.yishui.proId);
      if (!lines.length) { items.push({ target: 'yishui', action: 'bookKeep', label: inv.invoice_no, payload: null, preBlockers: ['这张票还没采集到易税项目（本地无明细行），先采集'] }); continue; }
      // 2026-12-10：subjectPlan 已把「唯一成本科目 / 按金额匹配分录行」都算进 byInv，这里不再兜底重复；
      // 取不到就是真的定不了（多科目且票额对不上任何一行），如实报出来转人工，不猜。
      const sp = plan.byInv.get(Number(inv.id)) || null;
      const ct = sp ? costTypeOf(sp.subjectCode) : { costType: null, why: plan.costs.length > 1 ? `这张票在凭证里对不上唯一的成本费用分录行（凭证有 ${plan.costs.length} 个成本科目：${plan.costs.join('/')}），定不了费用类型，请先在易税按实际科目选一次` : '凭证没有成本费用科目' };

      // F-382 检测：按每张发票判断一次（不是按每条历史行），用最可信的一条记录（ysLines 已按 fetched_at DESC/id DESC 排序，
      // 取第一条）代表这张发票的"易税现值"。若对每条历史行都单独反查，同一张发票可能有多条不同 source_invoice_id 的旧行，
      // 各自指向不同的历史凭证，会产生互相矛盾的多条提示（如同时建议挂到两张不同的凭证），只有最新一条才是当前真实状态。
      const latest = lines[0];
      const latestAlreadyAtTarget = String(latest.book_period || '') === target.bookPeriod && String(latest.book_no == null ? '' : latest.book_no).trim() === target.bookNo;
      let staleRelation = null;
      if (!latestAlreadyAtTarget && !matchesHistory(latest.book_period, latest.book_no)) {
        const realV = findRealVoucher(latest.book_period, latest.book_no);
        if (realV && realV.id !== v.id) staleRelation = realV;
      }
      // F-382 分流（2026-12-15）：按号段映射定性 —— 只有「既非现号、也非本凭证历史号，而该号现属另一张凭证」
      //   才需要人工确认（other_owner）；本凭证历史号已在上面走 F-378 noop 放行，不会再到这里。
      const ownerCls = NM.classify({
        targetPeriod: target.bookPeriod, currentNo: target.bookNo, history: histOld,
        ysPeriod: latest.book_period, ysNo: latest.book_no, owner: staleRelation,
      });
      if (staleRelation && ownerCls.kind === 'other_owner') {
        if (ignoreOwnerClash) {
          // 人工已确认「旧号碰巧被别的凭证占用、本票与该凭证无关」→ 不阻断，继续走正常路径（改写成本凭证现号）。
          warnClashes.push(`${inv.invoice_no}：易税现值 ${latest.book_period}/${latest.book_no} 在 NCC 对应「${staleRelation.summary || ''}」${staleRelation.book}-${staleRelation.voucher_date}（第${staleRelation.voucher_no}号），已按人工确认（与本票无关、仅号变更）强制改回 ${target.bookPeriod} 第${target.bookNo} 号`);
        } else {
        // F-382 未确认：只阻断这张发票，列出两种可能（① 号写错 → 重新回写强制改号；② 票改挂 → 到该凭证重新关联），
        //   不再断言「本地关联过时」，由人核对后选择，不自动提交。
        items.push({ target: 'yishui', action: 'bookKeep', invoiceId: inv.id,
          label: `${inv.invoice_no}：易税现值 ${latest.book_period}/${latest.book_no} 指向另一张凭证（需人工确认：改号还是改挂）`, payload: null,
          preBlockers: [`易税现值 ${latest.book_period}/${latest.book_no} 既不是本凭证（${v.book}-${v.voucher_date}「${v.summary || ''}」）的现号（${target.bookPeriod}第${target.bookNo}号${moveTxt}），也不在本凭证历史号（${histTxt}）里；该号现属 NCC 凭证 ${staleRelation.book}-${staleRelation.voucher_date}「${staleRelation.summary || ''}」（第${staleRelation.voucher_no}号，pk_voucher=${staleRelation.pk_voucher}）。F-382：两种可能——① 本票确属本凭证，只是易税里的号写错了（点「重新回写」选"我已核实与本票无关（仅凭证号历史变更），强制改回本票号"）；② 发票实际已改挂到第${staleRelation.voucher_no}号凭证（应到该凭证重新关联发票，不要改号）。系统不自动提交，请人工核对后选择`],
          local: snapOfDed(latest, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null,
          suggestedVoucherId: staleRelation.id, suggestedPkVoucher: staleRelation.pk_voucher, f382Kind: ownerCls.kind });
        continue;
        }
      }

      // 2026-12-14（用户第 2 条）：forceTarget 只由「重新回写」五步入口使用 —— 凭证号在 NCC 被重排、
      //   易税里还记着旧号（或已验收 15 锁在旧号）时，普通回写按 F-378 判「已回写，跳过」，用户点什么都改不了号。
      //   这个开关让这两种情形照常生成"指向本凭证现号"的 payload，交给五步（退验收→取消提交→补算→重提→复验收）。
      //   只取最新一条明细当现值：同一张票可能有多条历史行，逐条发五步会重复提交。
      const scan = forceTarget ? lines.slice(0, 1) : lines;
      for (const l of scan) {
        const alreadyAtTarget = String(l.book_period || '') === target.bookPeriod && String(l.book_no == null ? '' : l.book_no).trim() === target.bookNo;
        const ysSt = String(l.operate_status == null ? '' : l.operate_status);
        // 2026-12-10（用户 10 期 26 / 11 期 13 实测）：提交易税原来只挑未提交行、不接验收，
        //   而「回写」一到位凭证就判闭环（inv_wb 只看期间/号对不对），闭环后回写按钮消失 ——
        //   唯一带验收的动作没了入口，票停在「10 已提交待验收」，验收再也没人触发。
        //   现在提交易税也传 withAccept：已提交的行不重提（onlyUnsubmitted），但若已到本凭证
        //   期间/号且费用类型一致、又不是 15/认证态，就补一条验收，行为变成「提交+回写+验收」一体。
        if (onlyUnsubmitted && S.includes(ysSt)) {
          if (!alreadyAtTarget && matchesHistory(l.book_period, l.book_no)) {
            // 2026-12-15（号段映射）：易税已是本凭证历史号（重排旧号）且已提交 —— 不是"已是现号"，不再误报；
            //   无需重提，改现号走「重新回写」。
            const oldOwner = findRealVoucher(l.book_period, l.book_no);
            const bump = oldOwner && oldOwner.id !== v.id ? `（该旧号现由第${oldOwner.voucher_no}号「${oldOwner.summary || ''}」占用，与本票无关）` : '';
            items.push({ target: 'yishui', action: 'bookKeep', invoiceId: inv.id, noop: true,
              label: `${inv.invoice_no}：易税现值是本凭证历史号（重排旧号，已提交无需重提）`,
              payload: null, preBlockers: [],
              note: `易税现值 ${l.book_period}/${l.book_no} 是本凭证的 NCC 历史号（状态 ${ysSt}），属凭证号重排碰撞，无需重复提交${bump}；现号为 ${target.bookPeriod} 第${target.bookNo} 号，要改成现号请点「重新回写」`,
              local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
            continue;
          }
          if (withAccept && alreadyAtTarget && (!ct.costType || String(l.cost_type || '') === String(ct.costType)) && l.source_invoice_id && !NO_ACCEPT.has(ysSt)) {
            items.push({ target: 'yishui', action: 'accept', invoiceId: inv.id,
              label: `${inv.invoice_no}：${target.bookPeriod} 第${target.bookNo} 号已提交，补验收（10→15）`,
              payload: { invNo: inv.invoice_no, ysInvoiceId: String(l.source_invoice_id), proId: String(l.pro_id) },
              preBlockers: [], note: '本行已回写到位，本次只补验收；网关写前回读状态=10 才发，其余状态如实阻断',
              local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
          } else {
            // 已提交且没有可补的验收（已到位且 15/认证态，或易税停在别的号）→ 如实说"无需再提交"，不留空结果
            // 让页面把"什么都没发"当成"已提交"（2026-12-07 假成功止血同一条原则）。
            // 2026-12-15：不在本凭证现号时不能再说「易税已是 target」，如实说明现值并指向「重新回写」。
            items.push({ target: 'yishui', action: 'bookKeep', invoiceId: inv.id, noop: true,
              label: alreadyAtTarget
                ? `${inv.invoice_no}：易税已是 ${target.bookPeriod} 第${target.bookNo} 号（状态 ${ysSt}），无需再提交`
                : `${inv.invoice_no}：易税现值 ${l.book_period}/${l.book_no}（状态 ${ysSt}）不是本凭证现号，提交易税不重复提交；要改号请点「重新回写」`,
              payload: null, preBlockers: [],
              note: alreadyAtTarget
                ? `本行已提交（状态 ${ysSt}），提交易税不再重复提交`
                : `本行已提交（状态 ${ysSt}），现值 ${l.book_period}/${l.book_no} 不是本凭证现号 ${target.bookPeriod} 第${target.bookNo} 号；提交易税不重复提交，改号走「重新回写」`,
              local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
          }
          continue;
        }
        // 2026-12-10：易税现值已是本凭证现号 → 若费用类型也没问题，本来就没有活要干，先返回"无需回写"。
        // 此前仍继续推费用类型，遇到「凭证多成本科目 / 本地快照费用类型为空」就报成阻断，
        // 用户看到的"未写入：费用类型：票无草稿分录对应…"是误报（实测 2026-10 第8号 4 张票
        // 早已在 2026-10/8、状态 15、费用类型正确，一张都不需要写）。
        // 但「已到位、费用类型却对不上（含本地快照为空、真值未知）」的不能 noop 掉：那正是
        // yishui.costTypeFix 的活（2026-10 第29号 ID0049 就是这种），必须继续往下生成条目。
        const costOk = !ct.costType || String(l.cost_type || '') === String(ct.costType);
        if (alreadyAtTarget && costOk) {
          // 2026-12-10：状态 10（已提交待验收）是"回写已到位但没验收"。此时点回写不能再只 noop，
          // 否则凭证显示绿色、易税却停在 10，验收永远要跑去发票页单独点。改成生成验收项（同一个 payload 口径）。
          // 2026-12-10（审计 #6）：本地快照可能滞后（本地 05、易税实为 10，如易税侧被取消过又重提）。
          //   原来只认快照=10，这种行会走 noop "无需回写"→ 验收永远不发生。改为：只要不是"15/认证态"就生成验收条目，
          //   真值交给网关写前回读（05 → 如实阻断"先提交"，10 → 验收，越过界的一律不动），不在这里赌快照。
          if (withAccept && l.source_invoice_id && !NO_ACCEPT.has(ysSt)) {
            items.push({ target: 'yishui', action: 'accept', invoiceId: inv.id,
              label: ysSt === '10'
                ? `${inv.invoice_no}：易税已是 ${target.bookPeriod} 第${target.bookNo} 号，验收（10→15）`
                : `${inv.invoice_no}：易税已是 ${target.bookPeriod} 第${target.bookNo} 号，补验收（本地快照 ${ysSt || '未知'}，以易税实时状态为准）`,
              payload: { invNo: inv.invoice_no, ysInvoiceId: String(l.source_invoice_id), proId: String(l.pro_id) },
              preBlockers: [], note: '回写已到位，本次只补验收；网关写前回读状态=10 才发，其余状态如实阻断',
              local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
          } else {
            items.push({ target: 'yishui', action: 'bookKeep', invoiceId: inv.id, noop: true,
              label: `${inv.invoice_no}：易税已是 ${target.bookPeriod} 第${target.bookNo} 号，无需回写`,
              payload: null, preBlockers: [],
              note: `易税现值 ${target.bookPeriod}/${target.bookNo}（状态 ${l.operate_status || '未知'}）已是本凭证现号，无需重复回写`,
              local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
          }
          continue;
        }
        const base = { invNo: inv.invoice_no, ysInvoiceId: l.source_invoice_id || null, proId: String(l.pro_id), invType: inv.invoice_type, taxCents: inv.tax_cents, deductedCents: l.deduction_cents == null ? null : Number(l.deduction_cents) };
        const pre = [];
        if (!l.source_invoice_id) pre.push('本地明细行缺易税源端行 ID（source_invoice_id），不能安全提交，先同步');
        if (!ct.costType) pre.push(`费用类型：${ct.why}`);
        if (dedCentsOf(l, inv) == null) items.push({ target: 'yishui', action: 'deduction', label: `${inv.invoice_no} 先算抵扣额（D8 自动算抵扣）`, payload: base, preBlockers: pre.filter(x => !/费用类型/.test(x)), local: snapOfDed(l, inv) });
        // 2026-12-10 修：历史号判断必须让位于「费用类型不符」。
        //   08 期 18 号（票 ID0027）：易税已是 2026-08 第18号（本凭证现号），
        //   但费用类型被按模板改成了「材料费 133」，实际记账是「安全文明费 165」。
        //   原来这里只要 matchesHistory 就整条跳过，于是 yishuiCostTypeFix 筛不出这张票
        //   （它只收 payload 非空的条目），纠正入口点了没反应，用户只能去易税手工走五步。
        //   现在：历史号**且费用类型也对**才跳过；费用类型不符要继续往下生成纠正条目。
        if (matchesHistory(l.book_period, l.book_no) && costOk && !forceTarget) {
          // 2026-12-15（号段映射 + F-382 分流）：易税现值是本凭证 NCC 历史号 → 属凭证号重排碰撞，不是阻断：
          //   noop 放行并留一条 warning 说明号段（旧号 → 现号）；如需把易税更新为现号，用「重新回写」（forceTarget）。
          const oldOwner = findRealVoucher(l.book_period, l.book_no);
          const bump = oldOwner && oldOwner.id !== v.id ? `；该旧号现由第${oldOwner.voucher_no}号「${oldOwner.summary || ''}」占用（与本票无关）` : '';
          const msg = `${inv.invoice_no}：易税现值 ${l.book_period}/${l.book_no} 是本凭证 NCC 历史号（凭证号重排碰撞，已回写）${bump}；现号 ${target.bookPeriod} 第${target.bookNo} 号${moveTxt}，如需更新请点「重新回写」`;
          warnClashes.push(msg);
          items.push({ target: 'yishui', action: 'bookKeep', invoiceId: inv.id, noop: true, label: `${inv.invoice_no}：易税现值为本凭证历史号（NCC 已重排，无需重新提交）`, payload: null, preBlockers: [],
            note: `${msg}（F-378：凭证号重排，已回写，跳过）`, local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
          continue;
        }
        // 2026-12-10 晚（用户第 2 问：流程结束前已采集/提交/验收的票，结束后在单据上传）：
        //   易税已是 15（已验收）而期间/号又不是本凭证 —— 15 不能直接重提（易税会拒/语义不明），
        //   必须先取消验收再回写。这里如实给出阻断，不擅自替用户退验收（退验收要人工确认，
        //   五步 rewrite 入口 3.0 还没接到界面）。
        if (ysSt === '15' && !matchesHistory(l.book_period, l.book_no) && !forceTarget) {
          items.push({ target: 'yishui', action: 'bookKeep', invoiceId: inv.id, label: `${inv.invoice_no}：易税已验收（15）在 ${l.book_period || '空'}/${l.book_no || '空'}，需先取消验收才能回写本凭证`, payload: null,
            preBlockers: [`易税已验收（15）在 ${l.book_period || '空'}/${l.book_no || '空'}，本凭证要写 ${target.bookPeriod}/${target.bookNo}：15 状态下不能直接重提。请到易税「验收」里取消验收（10）后再点回写，或走「易税重新回写」五步（取消验收→取消提交→补算抵扣→重提→恢复验收）`],
            local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
          continue;
        }
        const bookItem = { target: 'yishui', action: 'bookKeep', invoiceId: inv.id, label: `${inv.invoice_no} → ${target.bookPeriod} 第${target.bookNo} 号${ct.name ? ' · ' + ct.name : ''}`, payload: { ...base, ...target, costType: ct.costType }, preBlockers: pre,
          local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null };
        items.push(bookItem);
        // 2026-12-10：真正回写的行接验收。网关按 items 顺序逐条 await 提交，bookKeep 写后回读通过（状态=10）
        // 才轮到 accept；accept 自己写前回读状态必须=10，回写失败/被阻断的不会误验。见 catalog.js#yishui:accept。
        // 2026-12-15：forceTarget（重新回写）不在这里追加 accept——五步计划本身已含验收（原 10/15 都到 15），
        //   再追加一条会重复提交验收。
        if (withAccept && !pre.length && !forceTarget) {
          items.push({ target: 'yishui', action: 'accept', invoiceId: inv.id,
            label: `${inv.invoice_no}：回写后验收（10→15）`,
            payload: { invNo: inv.invoice_no, ysInvoiceId: base.ysInvoiceId, proId: base.proId },
            preBlockers: [], note: '链式步骤：上一条 bookKeep 成功（易税状态=10）后才执行',
            local: snapOfDed(l, inv), subject: sp ? { ...sp, costTypeName: ct.name || null } : null });
        }
      }
    }
    return { items, blockers: [], target, warnings: warnClashes, numberMap: { history: histNos, transitions: histMove } };
  }

  /**
   * 易税验收（10 已提交待验收 → 15 已验收待认证）。
   * 入参是「发票 → 待验收」清单勾选出来的 **易税明细行本地 id**（yishui_invoice_line.id）。
   * 与 2.1 acceptService 口径一致：按源端行（source_invoice_id）逐行验收，绝不整票默认验收；
   * 缺源端行 ID 的旧快照行直接阻断，本地状态只作提示，是否可验以写前实时回读为准。
   */
  function yishuiAccept(lineIds) {
    const ids = (lineIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!ids.length) return { items: [], blockers: ['没有选中待验收明细行（验收按易税明细行执行，不能整票默认验收）'] };
    const items = [];
    for (const id of ids) {
      const l = one('SELECT * FROM v3_yishui_invoice_line WHERE id=?', id);
      if (!l) { items.push({ target: 'yishui', action: 'accept', label: `明细行 ${id}`, payload: null, preBlockers: ['本地没有这条明细行（可能已被同步替换），先刷新待验收清单'] }); continue; }
      const book = bookByProId(l.pro_id);
      const pre = [];
      if (!l.source_invoice_id) pre.push('本行缺易税源端行 ID（source_invoice_id），不能按行验收；先同步易税');
      if (!book) pre.push(`易税项目 ${l.pro_id} 不在 books.json 白名单`);
      items.push({ target: 'yishui', action: 'accept', label: `${l.inv_no}${book ? ' · ' + (book.label || book.key) : ''}`,
        payload: { invNo: l.inv_no, ysInvoiceId: l.source_invoice_id, proId: String(l.pro_id) },
        preBlockers: pre, local: snapOf(l) });
    }
    return { items, blockers: [], target: 'yishui' };
  }

  /** 费用类型纠正：已提交但费用类型与记账科目不符的行 */
  function yishuiCostTypeFix(vid) {
    const w = yishuiWriteback(vid);
    const SUB = (R.yishuiStatus.submitted || []).map(String);
    // 2026-12-10：原来要求"本地快照费用类型非空"才算不符，但 T0/结算单行的快照常常 cost_type 为空
    // （实时回读才有值，如 ID0049 快照 null、易税实际是 202 其他），
    // 结果纠正入口根本筛不出这张票（演练 total=0），用户只能手工去易税页面走 5 步。
    // 改为：只要"已提交"且本地费用类型（含空）≠ 目标，就交给纠正流程；真实现值由写前回读判定，
    // 已是目标时多步流程第一步就 noop（liveMulti 会按实时快照算 goal 并短路）。
    const items = w.items.filter(x => x.action === 'bookKeep' && x.payload && x.local && x.payload.costType
        && SUB.includes(String(x.local.operateStatus))
        && String(x.local.costType || '') !== String(x.payload.costType))
      .map(x => ({ ...x, action: 'costTypeFix', label: `${x.payload.invNo} 费用类型 ${x.local.costTypeName || x.local.costType || '未知'} → ${(x.subject && x.subject.costTypeName) || x.payload.costType}`, payload: { ...x.payload, bookPeriod: undefined, bookNo: undefined } }));
    return { items, blockers: items.length ? [] : ['没有费用类型与记账科目不符的已提交行'], target: w.target };
  }

  /* -------- 易税：采集 + 算抵扣（单据 / 发票） -------- */
  function yishuiCollect({ oaId, invoiceId }) {
    let invs = []; let book = null;
    if (oaId) {
      const d = one('SELECT id, project FROM v3_oa_document WHERE id=?', Number(oaId));
      if (!d) return { items: [], blockers: [`单据 ${oaId} 不存在`] };
      book = bookByKey(d.project);
      invs = q('SELECT i.* FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id WHERE r.oa_id=? ORDER BY i.id', Number(oaId));
    } else {
      const i = one('SELECT * FROM v3_invoice WHERE id=?', Number(invoiceId));
      if (!i) return { items: [], blockers: [`发票 ${invoiceId} 不存在`] };
      invs = [i];
    }
    const items = [];
    for (const inv of invs) {
      const lines = ysLines(inv.invoice_no, book && book.yishui ? book.yishui.proId : null);
      // 2026-12-22：网关预检前已对「票已入池但本地无明细行」补抓过一次（p5/gateway.js#hydrateYishuiLines）；
      // 走到这里仍无行 = 易税里确实查不到（未入池/OCR 未完成），文案不能说成「票还没进易税池」误导人
      if (!lines.length) { items.push({ target: 'yishui', action: 'collect', label: inv.invoice_no, payload: null, preBlockers: ['本地无易税明细行：易税里也查不到这张票（可能尚未入池或 OCR 未完成），稍后重试或重新上传入池'] }); continue; }
      for (const l of lines) {
        const b = bookByProId(l.pro_id);
        const base = { invNo: inv.invoice_no, ysInvoiceId: l.source_invoice_id || null, proId: String(l.pro_id), deptId: b && b.yishui ? b.yishui.deptId : null };
        const pre = []; if (!b) pre.push(`易税项目 ${l.pro_id} 不在 books.json 白名单`);
        items.push({ target: 'yishui', action: 'collect', label: `${inv.invoice_no} 采集到项目 ${l.pro_id}`, payload: base, preBlockers: pre, local: snapOf(l) });
        items.push({ target: 'yishui', action: 'deduction', label: `${inv.invoice_no} 算抵扣额`, payload: { invNo: base.invNo, ysInvoiceId: base.ysInvoiceId, proId: base.proId, invType: inv.invoice_type, taxCents: inv.tax_cents }, preBlockers: pre, local: snapOfDed(l, inv) });
      }
    }
    return { items, blockers: invs.length ? [] : ['该单据没有关联发票'] };
  }

  /* -------- 易税：上传入池 -------- */
  function yishuiUpload(invoiceIds) {
    const ids = (invoiceIds || []).map(Number).filter(Boolean);
    const rows = ids.length ? q(`SELECT f.*, i.invoice_no FROM v3_invoice_file f JOIN v3_invoice i ON i.id=f.invoice_id WHERE f.invoice_id IN (${ids.map(() => '?').join(',')})`, ...ids)
      : q("SELECT f.*, i.invoice_no FROM v3_invoice_file f JOIN v3_invoice i ON i.id=f.invoice_id WHERE IFNULL(i.pool_upload_status,'') NOT IN ('ok','in_pool') ORDER BY f.id LIMIT 20");
    const items = rows.map(f => ({ target: 'yishui', action: 'upload', label: `${f.invoice_no || ''} ${String(f.file_path || '').split(/[\\/]/).pop()}`.trim(),
      payload: { fileHash: f.file_hash, fileName: String(f.file_path || '').split(/[\\/]/).pop(), mime: f.mime_type, expectInvNo: f.invoice_no || null }, preBlockers: f.file_hash ? [] : ['本地无文件哈希'] }));
    return { items, blockers: items.length ? [] : ['没有待上传的票'] };
  }

  /* -------- OA：转账通知 / 备用金补足 -------- */
  function transferItems(rows, issueDate) {
    return rows.map(x => ({ target: 'oa', action: 'transfer.stage', label: `${x.projectLabel || x.project_label} ${x.summary} ${((x.amountCents ?? x.amount_cents) / 100).toFixed(2)}`,
      payload: { candidateId: x.candidateId || x.candidate_id || x.id, projectLabel: x.projectLabel || x.project_label, amountCents: x.amountCents ?? x.amount_cents, summary: x.summary, kind: x.kind, month: String(x.month), issueDate }, preBlockers: [] }));
  }
  function transferBatch(batchId) {
    const b = one('SELECT * FROM v3_transfer_batch WHERE id=?', Number(batchId));
    if (!b) return { items: [], blockers: [`转账批次 ${batchId} 不存在`] };
    const rows = q('SELECT * FROM v3_transfer_batch_item WHERE batch_id=? ORDER BY id', Number(batchId));
    return { items: transferItems(rows, b.issue_date || String(b.started_at || '').slice(0, 10)), blockers: [], batch: b };
  }
  function reserveBatch(batchId) {
    const b = one('SELECT * FROM v3_reserve_batch WHERE id=?', Number(batchId));
    if (!b) return { items: [], blockers: [`补足批次 ${batchId} 不存在`] };
    const rows = q('SELECT * FROM v3_reserve_batch_item WHERE batch_id=? ORDER BY id', Number(batchId));
    const bookOfV = vid => { const m = String(vid || '').match(/(\d+)$/); const v = m ? one('SELECT book FROM v3_ncc_voucher_active WHERE id=?', Number(m[1])) : null; return v ? v.book : null; };
    return { items: [reserveItem(rows.map(r => ({ book: bookOfV(r.voucher_id), docNo: r.doc_no, fdId: r.fd_id, date: r.business_date, person: r.person, payDate: r.pay_date, amountCents: r.amount_cents, kind: r.kind, summary: r.summary, voucherId: r.voucher_id })), null)], blockers: [], batch: b };
  }
  function reserveItem(docs, meta) {
    const books = new Set(docs.map(d => d.book).filter(Boolean));
    const pays = docs.map(d => d.payDate).filter(Boolean).sort();
    const first = docs[0] || {};
    const bk = bookByKey(first.book) || null;
    return { target: 'oa', action: 'reserve.stage', label: `备用金补足 ${docs.length} 行`, preBlockers: books.size > 1 ? ['跨账簁：补足表按项目分开做'] : [],
      payload: { batchKey: intentHash('oa', 'reserve.docs', docs.map(d => d.docNo).sort()).slice(0, 16), bookLabel: (meta && meta.bookLabel) || (bk && bk.label) || null,
        periodFrom: (meta && meta.periodFrom) || pays[0] || null, periodTo: (meta && meta.periodTo) || pays[pays.length - 1] || null, rows: docs.map(d => ({ docNo: d.docNo, fdId: d.fdId, date: d.date, person: d.person, payDate: d.payDate, amountCents: d.amountCents, kind: d.kind, summary: d.summary })) } };
  }

  /** 7.5 预检（D8 自动算抵扣）：只读找出"可抵扣票种 + 税额>0 + 易税抵扣额为空"的票，给出将经网关提交的 deduction；本函数不提交 */
  function deductionCandidates(oaIds) {
    const ids = (oaIds || []).map(Number).filter(Boolean);
    // 2026-12-27：90 等「优先不抵扣但先过易税」票种同样要触发易税计算抵扣额
    const ded = [...(R.deduction.deductibleTypes || []), ...(R.deduction.preferNonDeductibleTypes || [])].map(String);
    const where = ids.length ? `WHERE r.oa_id IN (${ids.map(() => '?').join(',')})` : '';
    const invs = q(`SELECT DISTINCT i.*, r.oa_id FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id ${where} ORDER BY i.id`, ...ids);
    const out = [];
    for (const inv of invs) {
      if (!ded.includes(String(inv.invoice_type)) || !(Number(inv.tax_cents) > 0)) continue;
      const lines = ysLines(inv.invoice_no, null);
      const need = lines.filter(l => l.deduction_cents == null);
      if (lines.length && !need.length) continue;
      for (const l of need.length ? need : [null]) out.push({ oaId: inv.oa_id, invoiceId: inv.id, invNo: inv.invoice_no, invType: inv.invoice_type, taxCents: inv.tax_cents,
        willSubmit: l ? { target: 'yishui', action: 'deduction', payload: { invNo: inv.invoice_no, ysInvoiceId: l.source_invoice_id, proId: String(l.pro_id), invType: inv.invoice_type, taxCents: inv.tax_cents } } : null,
        note: l ? '易税未返回抵扣额：生成凭证时经网关提交 deduction（D8）' : '票未进易税：先采集' });
    }
    return { policy: 'D8：生成凭证预检遇到缺抵扣额的票自动算抵扣；预检本身只读，算抵扣作为独立的易税写经网关提交（审计 7.5）', autoCalcOnDraft: !!(R.status.deduction && R.status.deduction.autoCalcOnDraft), count: out.length, items: out };
  }

  return { nccInsert, yishuiWriteback, yishuiCostTypeFix, yishuiAccept, yishuiCollect, yishuiUpload, transferBatch, transferItems, reserveBatch, reserveItem, deductionCandidates, costTypeOf, ysLines,
    _internal: { docOverAllocBlockers } };
}

module.exports = { createSources, docOverAllocBlockers };
