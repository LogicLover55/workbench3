'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 易税侧动作（2026-11-05 首版；2026-11-06 升 v2：抵扣额采集即算、费用类型按票取科目）
 *
 * 用户口径（第 3、5 条）：
 *   「为什么还有缺抵扣额、待采集易税的状态？这两种，应该直接从单据中提取发票附件
 *     在易税中做对应操作」
 *   「NCC 中易税回写修改为工作台可以直接写」
 *
 * 也就是说：状态不能只是"告诉你卡住了"，得带一个能点的动作：
 *   待采集        → 采集到项目（collect/false）
 *   缺抵扣额      → 让易税算抵扣（invoice4submit/deduction），算完回读 deductionAmount
 *   待回写        → 把 NCC 的期间+号写回易税（invoice4submit/bookKeep）
 *
 * 三条铁律：
 *   1. 抵扣额仍然只取易税 `deductionAmount`，本模块只**触发计算**，不自己按税率算（R-01）。
 *   2. 每个动作都"先算后写"：`apply !== true` 只回预览（要发什么报文、会改哪几张票），不碰易税。
 *   3. 写入后一律回读 listinfo 校验，并把回读结果落本地；回读不一致就报出来，不信 200。
 *
 * 已实测（2026-11-05）：对已提交（15）的票重复 bookKeep 同值，返回「提交成功」且
 * operateStatus 15→10、期间与号不变 —— 所以改号可以走重提交，不会产生第二张。
 * 副作用（2026-11-30 补）：回退到 10 时易税**不清验收人/验收日期**，之后验收接口一律回
 * 400「数据重复了，请检查一下提交信息」；writebackVoucher 回写成功后检测并 cancel 清干净。
 */
const { all, get, run } = require('../support/db');
const audit = require('../repositories/auditRepo');
const ysapi = require('../support/deny').denyModule('fetchers/ysapi.js');
const pool = require('../support/deny').denyModule('fetchers/yishuiPool.js');
const invoiceRepo = require('../repositories/invoiceRepo');
const statusService = require('../support/statusService');
const poolUpload = require('./poolUploadService');
const linkSync = require('./linkSyncService');
const costMap = require('../support/yishuiCostMap');
const subjRole = require('../support/rules').subjectRole;
const labels = require('../support/rules').labels;
const cfgMod = require('../support/config');
const { now } = require('../support/date');

const VERSION = 'yishui-action-v4-line';
const SUBMITTED = labels.yishuiStatuses('submitted');
const SUBMITTED_PH = SUBMITTED.map(() => '?').join(',');
const COLLECTED = ['05', '10', '15', '20'];

function ysCfgOf(book) {
  const c = cfgMod.load();
  const b = (c.books.books || []).find(x => x.key === book);
  const y = (b && b.yishui) || {};
  return { book, proId: y.proId || null, deptId: y.deptId || null };
}

function deductibleTypes() {
  const c = cfgMod.load();
  return ((c.rules.deduction || {}).deductibleTypes) || ['01', '04', '08', '10', '31', '51', '61', 'M0'];
}

function isDeductibleType(t) {
  return deductibleTypes().includes(String(t || ''));
}

/** 2026-12-27：优先不抵扣但必须先过易税的票种（90） */
function preferNonDeductibleTypes() {
  const c = cfgMod.load();
  return ((c.rules.deduction || {}).preferNonDeductibleTypes || []).map(String);
}
function isPreferNonDeductible(t) {
  return preferNonDeductibleTypes().includes(String(t || ''));
}

/** 期间 '10' + 财年 2026 → '2026-10'（易税 bookPeriod 口径） */
function periodOf(voucher) {
  const p = String(voucher.period || '').padStart(2, '0');
  return `${voucher.fiscal_year || new Date().getFullYear()}-${p}`;
}

function docInvoices(oaId) {
  return all(`SELECT i.id, i.invoice_no, i.invoice_type, i.total_cents, i.tax_cents,
      i.deductible_cents, i.collection_status, i.deduction_status, i.yishui_id
    FROM oa_invoice_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.oa_id=? ORDER BY i.id`, [Number(oaId)]);
}

/**
 * 每张票的「记账科目」→ 易税费用类型（2026-11-06 用户第 2 条）
 *
 * 起因：7 期 28 号凭证借方同时有 660223 业务招待费（800 元那张普票）和
 *   5501070401 差旅交通费（4 张通行费发票 + 1 张补助形式票），
 *   旧实现 costTypeOfVoucher 取「凭证里第一个成本科目」套给整张凭证的全部票，
 *   于是 4 张通行费发票全按招待费(234)提交易税 —— 用户实测发现。
 *
 * 正确口径：一张票选哪个费用类型，只看**这张票自己在凭证里对应的记账科目**。
 *   一张凭证可能是多张 OA 单合并（每单科目可能不同），所以必须按票解，不能按凭证解。
 *
 * 解析顺序（与生成凭证同一套纯函数，保证「凭证里记什么科目、易税就选什么费用类型」）：
 *   1) 票所属 OA 单据 → loadDoc + pickFor + expenseSubject/settle 成本行
 *   2) 解不出时退到凭证成本行：只有唯一成本科目才用它，多于一个则返回 null
 *      （不猜，让调用方报「科目对不上费用类型」由人去易税选一次）
 *
 * @returns {{byInvoice:Map<string,{subjectCode,subjectName,resolvedBy,oaId?,docNo?}>, costSubjects:string[]}}
 *   byInvoice  key = 发票号；costSubjects = 凭证借方成本科目（去重，兜底用）
 */
function subjectByInvoiceNo(voucherId) {
  const cfg = cfgMod.load();
  const costItems = cfgMod.fieldMap().costItems;
  // 延迟 require：voucherDraftService 会再拉 statusService，避免模块环
  const draftSvc = require('./voucherDraftService');
  const vrules = require('../support/rules').voucher;
  const render = require('../support/rules').voucherRender;

  const map = new Map();          // 票 → 记账科目（参与「提交/比对」的判定）
  const suggest = new Map();      // 票 → 单据模板建议（仅参考，不判定）

  /**
   * ① 草稿分录优先（2026-12-10 用户第 1 条：89 号 320 元/880 元「回写后没有返回税目比对」）
   *
   * 起因：本函数原来只按「单据模板」推一个科目，套给该单据下的**全部**票。
   *   89 号（DR-NH-202612-008，5 张零星报销单合并）实际有 4 个成本科目
   *   （办公费 5501070301 / 食堂费用 5501070701 / 工具用具费 5501060401），
   *   模板只给了一个 5501079901「其他」，于是 320 元（食堂）与 880 元（工具用具费）两张票
   *   的「应选费用类型」被算成「其他」→ 本地推不出唯一易税 ID → planCostType 为空 →
   *   详情页税目比对整列空白（2.1 直连 costtree 有 ID，会明确判「不一致」）。
   *   而草稿行本来就带 invoiceIds（生成草稿时按金额逐行挂的），是**精确**的票↔科目对应。
   */
  for (const dr of all(`SELECT d.lines_json FROM v3_voucher_bind_active b
      JOIN v3_voucher_draft d ON d.id=b.draft_id WHERE b.voucher_id=?`, [voucherId])) {
    let arr = [];
    try { arr = JSON.parse(dr.lines_json || '[]'); } catch (e) { arr = []; }
    for (const l of arr) {
      if (l.side !== 'debit' || !l.subjectCode || !Array.isArray(l.invoiceIds) || !l.invoiceIds.length) continue;
      const ids = l.invoiceIds.map(Number).filter(Boolean);
      if (!ids.length) continue;
      // 注意：all(sql, params) 只认数组参数，早期写成 ...ids 会只绑第一个 id（参数个数不符直接抛错）
      const invs = all(`SELECT invoice_no FROM invoice WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      for (const iv of invs) {
        const no = String(iv.invoice_no);
        if (map.has(no)) continue;
        map.set(no, {
          subjectCode: String(l.subjectCode), subjectName: l.subjectName || '',
          resolvedBy: 'draft_line', draftLineNo: l.no == null ? null : Number(l.no),
        });
      }
    }
  }

  // ② 形式发票（T0）：建票时就把「这张票冲哪一行科目」写了旁挂 json，直接按档取，最准。
  // 2026-11-12 用户第 34 条：凭证 94 的办公费 600 / 食堂 −300 两张形式票，都被套成「办公费」，
  // 就是因为下面兜底只认「凭证唯一成本科目」，而红字食堂行被 `debit_cents > 0` 排除了。
  // 懒加载 require：formInvoiceService 反过来依赖本模块，顶层 require 会成环。
  const formSvc = require('./formInvoiceService');
  for (const inv of all(`SELECT i.invoice_no FROM invoice_voucher_relation r
      JOIN invoice i ON i.id=r.invoice_id WHERE r.voucher_id=?`, [voucherId])) {
    const no = String(inv.invoice_no);
    if (map.has(no)) continue;
    const s = formSvc.subjectOfFormInvoice(no);
    if (s && s.subjectCode) {
      map.set(no, {
        subjectCode: s.subjectCode, subjectName: s.subjectName || '',
        resolvedBy: 'form_invoice',
      });
    }
  }

  // ③ 凭证实际记账科目（2026-12-10 用户第 7 条「提交易税后税目比对不一致」）
  //
  // 铁律：比对与提交的基准必须是**记账的事实**，不是「单据模板打算记什么」。
  //   起因（松岭 2026-12 第 9 号，id 504）：泥浆运费结算单模板推 5501040101「机械租赁」→ 143，
  //   而凭证实际记 5501069901「其他直接费-其他」→ 171，易税提交的也是 171。
  //   于是页面判「不一致」（假红），用户以为提交错了。
  //   同一口径还会造成**假绿**：08 期 18 号（id 120）实际记 5501060501「安全文明费」→165，
  //   模板推 140302「材料费」→133，易税也被「改费用类型」按模板改成 133，两边都错反而判一致。
  //   网关 sources.js#subjectPlan 早就是「草稿分录 > 凭证唯一成本科目 > 多科目不猜」，
  //   本函数此前漏了中间一级、直接跳模板，两条口径分叉才反复出事。现在两侧完全同序。
  //
  // 唯一成本科目才套（无歧义）；多于一个不猜 —— 与网关一致，页面显示「未判定」并给模板参考值。
  // 红字行（借 −300）也是成本费用，必须一起算，否则「唯一成本科目」会把红字行的科目抹掉。
  const lines = all(`SELECT subject_code, subject_path, subject_name, debit_cents
    FROM ncc_voucher_line WHERE voucher_id=? AND debit_cents<>0 ORDER BY line_no`, [voucherId]);
  const costs = [];
  const nameByCode = {};
  const costLines = [];
  for (const l of lines) {
    if (subjRole.roleOf(l) !== 'cost') continue;
    const code = String(l.subject_code || '');
    if (!code) continue;
    if (l.subject_name) nameByCode[code] = l.subject_name;
    if (!costs.includes(code)) costs.push(code);
    costLines.push({ code, cents: Number(l.debit_cents) || 0 });
  }

  /**
   * ①的校验：草稿分录只负责「这张票记在哪一行」，科目本身仍以凭证为准。
   * 用户在 NCC 里改过科目后，草稿不会自动跟着变（草稿是「打算记什么」，不是记账事实），
   * 所以草稿给的科目只要不在凭证真实记账的成本科目里，就判为已过期，直接弃用，
   * 让后面的「唯一成本科目 / 按金额匹配」接手；都不行就如实报未判定，绝不拿旧科目去判红绿。
   */
  const costSet = new Set(costs.map(String));
  for (const [no, v] of [...map]) {
    if (v.resolvedBy === 'draft_line' && !costSet.has(String(v.subjectCode))) map.delete(no);
  }

  const voucherInvs = all(`SELECT i.id, i.invoice_no, i.amount_cents, i.total_cents, i.deductible_cents
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id WHERE r.voucher_id=?`, [voucherId]);

  if (costs.length === 1) {
    for (const inv of voucherInvs) {
      const no = String(inv.invoice_no);
      if (map.has(no)) continue;
      map.set(no, {
        subjectCode: costs[0], subjectName: nameByCode[costs[0]] || '',
        resolvedBy: 'voucher_single_cost',
      });
    }
  } else if (costs.length > 1) {
    /**
     * ③b 多成本科目：按金额把票对到分录行（2026-12-10 用户第 7 条）。
     *
     * 起因：07-11 / 07-34 / 08-26 / 09-12 这几张「报销合并凭证」有 2–8 个成本科目，
     *   票没有草稿分录时原来一律退到单据模板，而合并报销单的模板只给一个「其他」，
     *   于是 5 张票被判「其他 vs 办公费/车辆费用/工具用具费」不一致 —— 全是假红。
     *   这几张凭证的分录行金额与票价**一一对得上**（不含税额或价税合计），是天然的精确对应。
     *
     * 2026-12-10 用户第 8 条修正（07-35 挂串）：**同额多票必须整组放弃，不许贪心先到先得**。
     *   07-35 里雨衣 260 元与液化气 260 元同额，分录只有一行「食堂费用 26000」；
     *   逐票贪心会把两张都挂到食堂费用（雨衣被挂串）。用户口径：那一行是液化气，
     *   雨衣在「其他」（与床合并成 54000 行）。
     *   金额本身无法区分同额票（数学上无唯一解），所以只采用「该行只被这一张票命中」的对应；
     *   一旦某行被 ≥2 张票命中，这些票全部退回模板/人工，宁可不判也不挂错。
     */
    const cand = new Map();   // 票号 → 命中行下标数组（仅当命中行的科目唯一）
    for (const inv of voucherInvs) {
      const no = String(inv.invoice_no);
      if (map.has(no)) continue;
      const amt = Number(inv.amount_cents) || 0;
      const tot = Number(inv.total_cents) || 0;
      // 第三种口径：价税合计 − 本票抵扣额。个人支付的报销单是按「逐票一行、金额 = 价税合计 − 抵扣额」记的
      // （voucherRender 的个人支付分支），抵扣额不等于税额时，前两种都对不上（2026-10 第 11 号就是这种）。
      const net = tot - (Number(inv.deductible_cents) || 0);
      const hits = costLines.map((l, i) => ({ l, i })).filter(x => x.l.cents !== 0
        && (x.l.cents === amt || x.l.cents === tot || (net !== 0 && x.l.cents === net)));
      const uniq = [...new Set(hits.map(x => x.l.code))];
      if (uniq.length === 1) cand.set(no, { idxs: hits.map(x => x.i), code: uniq[0] });
    }
    const usedBy = new Map();  // 行下标 → 命中它的票数
    for (const v of cand.values()) for (const i of v.idxs) usedBy.set(i, (usedBy.get(i) || 0) + 1);
    for (const [no, v] of cand) {
      if (!v.idxs.every(i => usedBy.get(i) === 1)) continue;   // 同额多票共享同一行 → 不猜
      map.set(no, {
        subjectCode: v.code, subjectName: nameByCode[v.code] || '',
        resolvedBy: 'amount_match',
      });
    }

    /**
     * ③c 按单据净额对分录行（2026-12-10 用户第 9 条：老凭证没有草稿时，逐单仍是唯一凭据）。
     *
     * 起因：7–10 月那批凭证是在 NCC 里直接做的，从来没有草稿分录（草稿功能 2026-11 才上线），
     *   一张凭证合并多个单据、每单一个成本科目，票额与行额又对不上（单据里还有补助、代扣等无票金额），
     *   于是 77 张票全成「未判定」。可这类凭证的分录行本来就是「一个单据一行」，
     *   行金额 = 该单占用额 − 该单在本凭证的票的抵扣合计，这是记账事实，不是猜。
     *   实测 11 张凭证里能定 64 张，且与易税现值全部一致、0 冲突。
     *
     * 约束同前：命中行的科目必须唯一；一行只能被一个单据占用（两个单据算出同一个净额 → 都不采用）；
     *   已经由金额匹配定过的票不再参与。
     */
    const vIds = new Set(voucherInvs.map(v => Number(v.id)));
    const docRows = all(`SELECT o.id AS oa_id, o.doc_no, o.amount_cents, r.allocation_cents
      FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id WHERE r.voucher_id=? ORDER BY o.id`, [voucherId]);
    const claims = [];
    for (const d of docRows) {
      const docInvs = all(`SELECT i.id, i.invoice_no, i.deductible_cents
        FROM oa_invoice_relation r JOIN invoice i ON i.id=r.invoice_id WHERE r.oa_id=?`, [d.oa_id])
        .filter(i => vIds.has(Number(i.id)));
      if (!docInvs.length) continue;
      const mine = docInvs.filter(i => !map.has(String(i.invoice_no)));
      if (!mine.length) continue;
      const ded = docInvs.reduce((s, i) => s + (Number(i.deductible_cents) || 0), 0);
      const base = Number(d.allocation_cents == null ? d.amount_cents : d.allocation_cents) || 0;
      const net = base - ded;
      if (!net) continue;
      const hits = costLines.map((l, i) => ({ l, i })).filter(x => x.l.cents !== 0 && x.l.cents === net);
      const uniq = [...new Set(hits.map(x => x.l.code))];
      if (uniq.length !== 1) continue;
      claims.push({ code: uniq[0], idxs: hits.map(x => x.i), invoices: mine.map(i => String(i.invoice_no)), oaId: d.oa_id, docNo: d.doc_no });
    }
    const claimed = new Map();
    for (const c of claims) for (const i of c.idxs) claimed.set(i, (claimed.get(i) || 0) + 1);
    for (const c of claims) {
      if (!c.idxs.every(i => claimed.get(i) === 1)) continue;   // 两个单据争同一行 → 都不采用
      for (const no of c.invoices) {
        if (map.has(no)) continue;
        map.set(no, {
          subjectCode: c.code, subjectName: nameByCode[c.code] || '',
          resolvedBy: 'doc_net', oaId: c.oaId, docNo: c.docNo,
        });
      }
    }
  }

  // ④ 单据模板：**只作参考，不参与判定**（2026-12-10 用户：模板就是生成草稿那套规则，草稿科目不一定对，人会改）。
  //   它是「按单据类型打算记哪个科目」，不是记账事实：人在 NCC 里改过科目，模板不会跟着变，
  //   拿它判红绿既可能冤枉（504：模板机械租赁 143 / 实际其他 171），也可能掩盖（120：模板材料费 133 /
  //   实际安全文明费 165，还按模板把易税改成了 133）。
  //   所以这里只填 suggestByInvoice（页面在「未判定」时显示「参考」，并注明不参与提交），
  //   绝不写进 byInvoice —— 写进去就等于让模板重新当基准。
  const oaIds = all('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=? ORDER BY oa_id', [voucherId])
    .map(r => Number(r.oa_id)).filter(Boolean);

  for (const oaId of oaIds) {
    let doc, tpl, variant, mode, subj = null;
    try {
      doc = draftSvc.loadDoc(oaId);
      mode = draftSvc.modeOf(doc.processType);
      tpl = cfgMod.templateFor(doc.processType, cfg);
      variant = tpl ? vrules.pickVariant(tpl, {
        title: doc.title, docNo: doc.docNo, amountCents: doc.amountCents,
        reason: doc.reason, costItems: doc.costItems, usage: doc.usage,
      }) : null;
      if (variant) {
        if (mode === 'expense') {
          subj = render.expenseSubject(doc, variant, costItems);
        } else if (mode === 'settle') {
          // 与 renderSettle 取同一行：金额来源 cost_net 的那一行
          const cl = (variant.lines || []).find(l => l.amountFrom === 'cost_net');
          if (cl && cl.subjectCode) subj = { subjectCode: String(cl.subjectCode), subjectName: cl.subjectName || '' };
        }
      }
    } catch (e) { subj = null; }
    if (!subj || !subj.subjectCode) continue;
    for (const inv of (doc.invoices || [])) {
      const no = String(inv.invoiceNo);
      if (suggest.has(no)) continue;
      const s = { subjectCode: String(subj.subjectCode), subjectName: subj.subjectName || '', oaId, docNo: doc.docNo };
      suggest.set(no, s);
    }
  }

  return { byInvoice: map, costSubjects: costs, suggestByInvoice: suggest };
}

/** 取易税当前全部明细行；同票号拆行时绝不再只取第一条。 */
async function ysRowsOf(invNo, proId) {
  const { rows } = await pool.fetchByInvoiceNo(invNo, proId || undefined);
  return rows.map(x => pool.normalizePoolRow(x, null));
}

/** 旧调用兼容：仅限采集等票级场景；2C 动作一律使用 ysRowsOf/明确行 ID。 */
async function ysRowOf(invNo, proId, sourceInvoiceId) {
  const rows = await ysRowsOf(invNo, proId);
  if (sourceInvoiceId != null && String(sourceInvoiceId) !== '') {
    return rows.find(x => String(x.ysInvoiceId || '') === String(sourceInvoiceId)) || null;
  }
  return rows.length ? rows[0] : null;
}

/**
 * 清掉「僵尸验收人」：状态已退回 10，易税却还留着 acceptor/acceptDate。
 * 这种行验收接口一律回 400「数据重复了，请检查一下提交信息」（2026-11-30 实测 67 行全跳过），
 * 只有 cancel 能清干净。cancel 传裸数组体，对象体会被拒「参数错误」。
 */
async function clearAcceptanceZombie(invNo, proId, ysId) {
  if (!ysId) return false;
  await ysapi.ysJson('/invoice/acceptance/cancel', { method: 'POST', body: [String(ysId)], timeout: 60000 });
  const after = await ysRowOf(invNo, proId, ysId);
  return !!(after && !after.acceptor);
}

/**
 * 把凭证关联票展开成易税明细行动作项。
 * targets=[{invNo,sourceInvoiceId}]：有 ID 只处理该行；无 ID 表示读取该票全部行，
 * 配合 onlyUnsubmitted 可在提交前再次按易税现值过滤。任何指定 ID 找不到都显式报失败。
 */
async function buildRowWork(invs, proId, opt = {}) {
  const work = [];
  const targets = Array.isArray(opt.targets) ? opt.targets : null;
  const lineIds = Array.isArray(opt.lineIds)
    ? new Set(opt.lineIds.map(String).filter(Boolean)) : null;
  for (const inv of invs) {
    const invTargets = targets ? targets.filter(t => String(t.invNo) === String(inv.invoice_no)) : null;
    if (targets && !invTargets.length) continue;
    const wanted = lineIds || (invTargets
      ? new Set(invTargets.map(t => t.sourceInvoiceId).filter(Boolean).map(String)) : null);
    const allForInvoice = invTargets && invTargets.some(t => !t.sourceInvoiceId);
    let rows = [];
    try { rows = await ysRowsOf(inv.invoice_no, proId); }
    catch (e) {
      work.push({ inv, row: null, fetchError: e });
      continue;
    }
    const selected = (!wanted || allForInvoice) ? rows : rows.filter(r => wanted.has(String(r.ysInvoiceId || '')));
    for (const row of selected) work.push({ inv, row, targetId: row.ysInvoiceId || null });
    if (wanted && !allForInvoice) {
      const found = new Set(selected.map(r => String(r.ysInvoiceId || '')));
      for (const id of wanted) {
        if (!found.has(id)) work.push({ inv, row: null, targetId: id, missingTarget: true });
      }
    }
    if (!rows.length && !wanted) work.push({ inv, row: null });
  }
  return work;
}

/** 全模块通用 sleep（重写/采集节流共用） */
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * 易税写动作节流（2026-11-10 用户第 11 条）：
 * 同一批里多张票背靠背调 collect/deduction，第二张必失败——易税接口处理有延迟，
 * 前一张还没落账，紧接着的采集要么被吞要么回读不到已采集状态（实证 oa 138 连采两张：
 * 15:28:10 日志 005 done / 006 failed(steps:[collect])，13 秒后手动重跑才好）。
 * 铁律本来就是「易税节流间隔 ≥4s」，这里把它落进代码，可用 YISHUI_WRITE_GAP_MS 覆盖。
 */
const YS_WRITE_GAP_MS = Math.max(2000, Number(process.env.YISHUI_WRITE_GAP_MS) || 4000);
const READBACK_TRIES = 3;

/**
 * 采集后回读：易税把票置为已采集有延迟，立即回读常拿到旧状态。
 * 轮询 tries 次（间隔 YS_WRITE_GAP_MS/2），任一次到已采集即返回；全失败返回最后一次结果。
 */
async function collectReadback(invNo, proId, tries = READBACK_TRIES) {
  let row = null;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await sleep(Math.round(YS_WRITE_GAP_MS / 2));
    row = await ysRowOf(invNo, proId);
    if (row && COLLECTED.includes(String(row.operateStatus))) return row;
  }
  return row;
}

/** 把易税行落本地（票面 + 明细 + 抵扣状态） */
function applyRow(book, row) {
  if (!row) return null;
  const a = invoiceRepo.applyPoolRow(row);
  invoiceRepo.upsertYishuiInvoiceFromPool(row);
  invoiceRepo.upsertYishuiLines([{
    invoiceId: row.ysInvoiceId || null,
    invNo: row.invNo, proId: row.proId || null, proName: null, keepNo: row.keepNo || null,
    book: book || null, bookPeriod: row.bookPeriod || null, bookNo: row.bookNo || null,
    amountTax: row.total, noTax: row.noTax, tax: row.tax, deduction: row.deductionCents,
    operateStatus: row.operateStatus, billingDate: row.date, seller: row.seller,
    commodity: null, invType: row.invType,
    // 回写费用类型（2026-11-10 用户第 7 条）：凭证详情要拿它与记账科目比对。
    // normalizePoolRow 恒带这两个键（易税行里没有就是 null），所以这里永远是"显式传"。
    costType: row.costType ?? null, costTypeName: row.costTypeName ?? null,
  }]);
  return a;
}

/** 一票多行时，只有全部源端行都写到本凭证期间/号，关系才可标 written。 */
function syncWritebackRelation(invoiceId, voucherId, bookPeriod, bookNo, hadDone) {
  const c = get(`SELECT COUNT(*) total,
      SUM(CASE WHEN book_period=? AND TRIM(IFNULL(book_no,''))=? THEN 1 ELSE 0 END) hit
    FROM yishui_invoice_line WHERE inv_no=(SELECT invoice_no FROM invoice WHERE id=?)
      AND IFNULL(source_invoice_id,'')<>''`, [bookPeriod, String(bookNo), invoiceId]);
  const status = Number(c && c.total || 0) > 0
    ? (Number(c.hit || 0) === Number(c.total) ? 'written' : 'pending')
    : (hadDone ? 'written' : 'pending');
  run(`UPDATE invoice_voucher_relation SET writeback_status=?,updated_at=?
    WHERE invoice_id=? AND voucher_id=?`, [status, now(), invoiceId, voucherId]);
}

async function doCollect(ysCfg, ysId, invoiceNo) {
  const billdate = new Date().toISOString().replace('Z', '+0800');
  await ysapi.ysJson('/invoice/invoice/collect/false', {
    method: 'PUT',
    body: {
      hasContract: 0, contractId: null,
      proId: ysCfg.proId, deptId: ysCfg.deptId,
      params: { Ids: [String(ysId)] }, billdate,
    },
    timeout: 60000,
  });
  return { invoiceNo, ysId };
}

/**
 * 让易税算抵扣额（R-01：只触发计算，不自己按税率算）
 *
 * selectType 的选择（2026-11-06 实测补正）：
 *   - 可抵扣票种 **且税额>0** → '1' 勾选认证，易税回 deductionAmount = 税额
 *   - 其余（32 普票 / T0 形式票 / 95 其他 / 税额为 0 的）→ '0' 不抵扣，易税回一个 0
 * ⚠️ 实测 M0 其他抵扣凭证（税额 0）用 '1' 调，易税返回成功但 deductionAmount 仍是 null，
 *    后续提交易税就被拒「缺少抵扣额」；换成 '0' 才回 0。所以税额 0 一律走 '0'。
 */
async function doDeduction(row) {
  const tax = row.taxCents == null ? null : Number(row.taxCents);
  // 税额未知时按老口径（只看票种）；调用方都传了 taxCents，正常走不到这里
  const special = isDeductibleType(row.invType) && (tax == null || tax > 0);
  const id = String(row.ysInvoiceId);
  const send = async st => ysapi.ysJson('/invoice/invoice4submit/deduction', {
    method: 'POST',
    body: st === '1'
      ? { selectType: '1', certificationType: '1', deductionRate: '1', deductionAmount: null, deductionRemark: null, data: [id] }
      : { selectType: '0', data: [id] },
    timeout: 60000,
  });
  try {
    await send(special ? '1' : '0');
  } catch (e) {
    // 2026-12-27：90 等优先不抵扣票种先按 selectType=0 过易税；易税不接受（拒绝/报错）→ 回退 selectType=1
    if (!special && isPreferNonDeductible(row.invType) && (tax == null || tax > 0)) {
      await send('1');
      return { ysId: id, special: true, fellBack: true };
    }
    throw e;
  }
  return { ysId: id, special };
}

/**
 * 单据级动作：采集 / 取抵扣额（可一次把两步都做完）
 *
 * v2.1.41：加 voucherId 模式 —— 已声明「本凭证无流程」的凭证没有 OA 单据，
 * 但票可以只挂在凭证上（形式发票/PDF 上传），这时按凭证取票做采集与抵扣额。
 *
 * @param {{oaId?:number, voucherId?:number, action?:'collect'|'deduction'|'auto', apply?:boolean, force?:boolean}} p
 */
async function docAction(p = {}) {
  const apply = p.apply === true;
  const action = p.action || 'auto';
  const voucherId = p.voucherId ? Number(p.voucherId) : null;
  let oaId = null;
  let book = null;
  let docNo = null;
  let invs = null;

  if (voucherId) {
    const v = get('SELECT * FROM ncc_voucher WHERE id=?', [voucherId]);
    if (!v) throw Object.assign(new Error(`凭证不存在：${voucherId}`), { code: 'NOT_FOUND' });
    book = v.book;
    docNo = `凭证 ${String(v.period || '').padStart(2, '0')} 期 ${v.voucher_no || '--'} 号`;
    invs = all(`SELECT i.id, i.invoice_no, i.invoice_type, i.total_cents, i.tax_cents,
        i.deductible_cents, i.collection_status, i.deduction_status, i.yishui_id
      FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
      WHERE r.voucher_id=? ORDER BY i.id`, [voucherId]);
    if (!invs.length) {
      throw Object.assign(new Error(`${docNo} 还没有挂发票，先上传发票再采集`), { code: 'NO_INVOICE' });
    }
  } else {
    oaId = Number(p.oaId);
    const doc = get('SELECT id, doc_no, project, processing_status FROM oa_document WHERE id=?', [oaId]);
    if (!doc) throw Object.assign(new Error(`单据不存在：${oaId}`), { code: 'NOT_FOUND' });
    book = doc.project;
    docNo = doc.doc_no;
    invs = docInvoices(oaId);
    if (!invs.length) throw Object.assign(new Error(`单据 ${docNo} 还没有发票，先在 OE 附件里识别/上传`), { code: 'NO_INVOICE' });
  }

  const ysCfg = ysCfgOf(book);
  if (!ysCfg.proId) throw Object.assign(new Error(`账簿 ${book} 没配易税项目 id（config/books.json → yishui.proId）`), { code: 'BOOK_NCC_UNCONFIGURED' });

  const out = {
    ok: true, apply, action, version: VERSION,
    oaId, voucherId, docNo, book,
    items: [], summary: { total: invs.length, collect: 0, deduction: 0, skip: 0, needUpload: 0, failed: 0, deductPending: 0 },
  };

  // 待采集池索引只在真正需要时拉（一次 18 秒，进程内缓存 30 分钟）
  let poolIdx = null;
  // 上一张票是否真的对易税做过写动作（采集/抵扣）：是则下一张前先节流
  let prevWrote = false;

  for (const inv of invs) {
    // 票间节流（2026-11-10 用户第 11 条）：上一张刚写过易税就停一拍，
    // 否则第二张的采集必失败（易税还没处理完上一张）
    if (apply && prevWrote) await sleep(YS_WRITE_GAP_MS);
    prevWrote = false;
    const it = {
      invoiceId: inv.id, invNo: inv.invoice_no, type: inv.invoice_type,
      before: {
        collection: inv.collection_status, deductionCents: inv.deductible_cents,
        deductionStatus: inv.deduction_status, ysId: inv.yishui_id || null,
      },
      steps: [], result: 'skip', message: null,
    };
    try {
      let row = await ysRowOf(inv.invoice_no, ysCfg.proId);
      it.ys = row ? { status: row.operateStatus, bookPeriod: row.bookPeriod, bookNo: row.bookNo, deductionCents: row.deductionCents, costType: row.costType || null, ysId: row.ysInvoiceId } : null;

      // ---- 1) 采集 ----
      const collected = row && COLLECTED.includes(String(row.operateStatus));
      if (!collected) {
        // 采集 id 三级取：易税台账行 → 本地 yishui_id → 待采集池索引
        //   ① 本地 yishui_id 必须有：形式发票/手工录入建票时易税就回了 invoiceId，它和池里的
        //      invoiceId 是同一个数（实测 示例编号 → 224479），用它采集不需要查池。
        //   ② 池索引是 30 分钟进程缓存，刚建票时缓存里必然没有这张新票（2026-11-10 用户踩到：
        //      同一单连录两张形式票，第一张采集成功、第二张因缓存没刷新被判「池里也没有」而跳过），
        //      所以缓存未命中要强制刷新一次再查，不能拿旧缓存当结论。
        let poolId = row ? row.ysInvoiceId : null;
        if (!poolId && inv.yishui_id) poolId = String(inv.yishui_id);
        if (!poolId) {
          if (!poolIdx) poolIdx = await poolUpload.poolIndex({});
          poolId = poolIdx && poolIdx.ids ? poolIdx.ids.get(inv.invoice_no) : null;
          if (!poolId) {
            poolIdx = await poolUpload.poolIndex({ force: true });
            poolId = poolIdx && poolIdx.ids ? poolIdx.ids.get(inv.invoice_no) : null;
            it.steps.push({ step: 'pool_refresh', found: !!poolId });
          }
        }
        if (!poolId) {
          it.result = 'need_upload';
          it.message = '易税里还没有这张票（待采集池也没有，已强制刷新后仍无），先用附件上传到易税';
          out.summary.needUpload++;
          out.items.push(it);
          continue;
        }
        it.steps.push({ step: 'collect', send: { proId: ysCfg.proId, deptId: ysCfg.deptId, ysId: String(poolId) } });
        if (apply) {
          prevWrote = true;
          await doCollect(ysCfg, poolId, inv.invoice_no);
          // 易税置已采集有延迟：轮询回读（间隔 GAP/2 × 3 次），别读一次就判失败
          row = await collectReadback(inv.invoice_no, ysCfg.proId);
          it.steps[it.steps.length - 1].after = row ? { status: row.operateStatus } : null;
          if (!row || !COLLECTED.includes(String(row.operateStatus))) {
            it.result = 'failed';
            it.message = `采集后回读 ${READBACK_TRIES} 次仍不在已采集状态（间隔 ${Math.round(YS_WRITE_GAP_MS / 2)}ms）`;
            out.summary.failed++;
            out.items.push(it);
            continue;
          }
        }
        out.summary.collect++;
      }

      // ---- 2) 抵扣额 ----
      // 2026-11-06 用户第 1 条：「只要采集过，直接计算抵扣额」。
      // 旧实现要求 `可抵扣票种 && 税额>0` 才去算，结果 T0 形式发票（税额恒 0）、
      // 32 数电普票、M0 一直停在「缺抵扣额」，等到提交易税时被易税拦住。
      // 现在改成：只要易税还没给过抵扣额（null）就算，票种只决定 selectType
      //   （可抵扣票种 selectType=1 勾选认证；其余 selectType=0 不抵扣，易税照样回一个 0）。
      const needDed = row ? row.deductionCents == null : inv.deductible_cents == null;
      if (needDed) {
        const pvSt = (isDeductibleType(inv.invoice_type) && Number(inv.tax_cents || 0) > 0) ? '1' : '0';
        it.steps.push({ step: 'deduction', send: { selectType: pvSt, ...(pvSt === '0' && isPreferNonDeductible(inv.invoice_type) && Number(inv.tax_cents || 0) > 0 ? { fallbackSelectType: '1' } : {}) } });
        if (apply) {
          // 抵扣额单独兜异常：采集已经成功了，不能因为"算抵扣这一步报错"就说整张票没处理
          try {
            prevWrote = true;
            await doDeduction({ invType: inv.invoice_type, taxCents: inv.tax_cents, ysInvoiceId: (row && row.ysInvoiceId) || inv.yishui_id });
            row = await ysRowOf(inv.invoice_no, ysCfg.proId);
            it.steps[it.steps.length - 1].after = row ? { deductionCents: row.deductionCents, status: row.operateStatus } : null;
            if (!row || row.deductionCents == null) {
              // 采集/提交本身没失败，只是易税还没给数（如专票待认证）：记警告，不判整单失败
              it.result = 'done';
              it.message = '票据已在易税，但易税还没返回抵扣额（专票需税务会计认证后才出数）';
              out.summary.deductPending++;
            }
          } catch (e) {
            it.result = 'done';
            it.message = `票据已在易税，但算抵扣额报错：${e.message}`;
            out.summary.deductPending++;
          }
        }
        out.summary.deduction++;
      }

      if (it.steps.length === 0) {
        it.message = '已是易税已采集状态，抵扣额也齐了，无需动作';
        out.summary.skip++;
      } else if (it.result !== 'done') {
        // 抵扣额未回数时上面已标 done + 说明，不要覆盖成 preview
        it.result = apply ? 'done' : 'preview';
      }

      if (apply && row) {
        applyRow(book, row);
        it.after = {
          collection: row.operateStatus, deductionCents: row.deductionCents,
          bookPeriod: row.bookPeriod, bookNo: row.bookNo,
        };
      }
      out.items.push(it);
    } catch (e) {
      it.result = 'failed';
      it.message = e.message;
      out.summary.failed++;
      out.items.push(it);
    }
  }

  if (apply) {
    // 抵扣状态重算（只影响这批票）→ 单据状态重算
    const c = cfgMod.load();
    const types = ((c.rules.deduction || {}).deductibleTypes) || [];
    if (types.length) invoiceRepo.refreshDeductionStatus(types);
    // 采集会把单据发票集合补齐 → 凭证挂票关系跟着对齐（否则凭证详情仍是「待上传发票」）
    // 凭证模式（无 OA 单据）没有单据关系可对齐，跳过
    if (oaId) {
      try { linkSync.syncByOa(oaId, { apply: true }); } catch (e) { /* 关系自愈失败不影响采集结果 */ }
      out.recalc = statusService.refreshPage({ docIds: [oaId], apply: true }).applied;
    }
    audit.logOperation({
      operationType: 'yishui_' + action, objectType: oaId ? 'oa' : 'voucher',
      objectId: String(oaId || voucherId),
      before: null,
      after: { items: out.items.map(x => ({ invNo: x.invNo, result: x.result, steps: x.steps.map(s => s.step) })) },
      operator: p.operator || 'web',
    });
  }
  out.ok = out.summary.failed === 0;
  return out;
}

/**
 * 凭证级：把 NCC 的期间 + 号写回易税（bookKeep）
 *
 * 只写「本凭证关联的票」；每张写前先读易税当前值，写后回读校验。
 * 已经是目标值的直接跳过（幂等），所以重复点不会重复提交。
 *
 * @param {{voucherId:number, apply?:boolean, invoices?:string[]}} p
 */
async function writebackVoucher(p = {}) {
  const id = Number(p.voucherId);
  const apply = p.apply === true;
  const v = get('SELECT * FROM ncc_voucher WHERE id=?', [id]);
  if (!v) throw Object.assign(new Error(`凭证不存在：${id}`), { code: 'NOT_FOUND' });
  const ysCfg = ysCfgOf(v.book);
  if (!ysCfg.proId) throw Object.assign(new Error(`账簿 ${v.book} 没配易税项目 id`), { code: 'BOOK_NCC_UNCONFIGURED' });

  const wantPeriod = periodOf(v);
  const wantNo = String(v.voucher_no);

  let invs = all(`SELECT i.id, i.invoice_no, i.invoice_type, i.tax_cents, i.yishui_id,
      i.collection_status, r.writeback_status
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.voucher_id=? ORDER BY i.id`, [id]);
  if (Array.isArray(p.invoices) && p.invoices.length) {
    const set = new Set(p.invoices.map(String));
    invs = invs.filter(i => set.has(i.invoice_no));
  }

  const out = {
    ok: true, apply, version: VERSION, voucherId: id,
    voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
    target: { bookPeriod: wantPeriod, bookNo: wantNo },
    items: [], summary: { total: 0, willWrite: 0, already: 0, done: 0, failed: 0, costFixed: 0, acceptorCleared: 0 },
  };
  if (!invs.length) {
    out.ok = false;
    out.message = '本凭证没有关联发票，无需回写';
    return out;
  }

  const work = await buildRowWork(invs, ysCfg.proId, p);
  out.summary.total = work.length;
  if (!work.length) {
    out.ok = true;
    out.message = '指定范围内没有可处理的易税明细行';
    return out;
  }

  // 每张票的记账科目 → 费用类型（一次算好，全凭证共用）
  const plans = subjectByInvoiceNo(id);
  const planOf = (invNo) => {
    const hit = plans.byInvoice.get(String(invNo));
    if (hit) return hit;
    // 兜底：票没有单据关系（历史/手工挂票），凭证里又只有一个成本科目，才按它走
    if (plans.costSubjects.length === 1) {
      return { subjectCode: plans.costSubjects[0], subjectName: '', resolvedBy: 'voucher_single_cost' };
    }
    return null;
  };

  for (const w of work) {
    const inv = w.inv;
    let row = w.row;
    const it = {
      invoiceId: inv.id, invNo: inv.invoice_no, type: inv.invoice_type,
      sourceInvoiceId: (row && row.ysInvoiceId) || w.targetId || null,
      lineTotalCents: row ? row.total : null,
      before: null, result: 'skip', message: null,
    };
    try {
      if (w.fetchError) throw w.fetchError;
      if (!row) {
        it.result = 'failed';
        it.message = w.missingTarget
          ? `易税当前明细里找不到指定行 ${w.targetId}；可能已删除或更换 ID，请先同步后再操作`
          : (inv.collection_status === 'collected'
            ? `易税里查不到这张票（本地记录为已采集）：核对票号 ${inv.invoice_no} 是否与易税一致，或该票已在易税被删除`
            : '这张票还没采集到易税项目，先在单据抽屉点「采集」，采集成功后再回写');
        it.needCollect = inv.collection_status !== 'collected';
        out.summary.failed++;
        out.items.push(it);
        continue;
      }
      it.before = {
        status: row.operateStatus, bookPeriod: row.bookPeriod, bookNo: row.bookNo,
        costType: row.costType || null, costTypeName: row.costTypeName || null,
        deductionCents: row.deductionCents,
      };
      if (!row.ysInvoiceId) throw new Error('易税当前行缺少 invoiceId，不能安全提交；请先同步明细');
      if (p.onlyUnsubmitted && SUBMITTED.includes(String(row.operateStatus))) {
        it.result = 'already';
        it.message = '该行已在易税提交，本次不重复处理';
        out.summary.already++;
        out.items.push(it);
        continue;
      }

      // ---- 这张票该用哪个费用类型：按它自己的记账科目，不取凭证第一行 ----
      const plan = planOf(inv.invoice_no);
      let picked = null;
      if (plan && plan.subjectCode) {
        try { picked = await costMap.forSubject(plan.subjectCode); } catch (e) { picked = null; }
      }
      const planCostType = picked ? String(picked.costType) : null;
      if (plan) {
        it.costTypePlan = {
          subjectCode: plan.subjectCode,
          subjectName: plan.subjectName || null,
          costType: planCostType,
          costTypeName: picked ? picked.name : null,
          docNo: plan.docNo || null,
          source: plan.resolvedBy || 'voucher_single_cost',
        };
      }
      // 易税里已选过、但与本票记账科目不符 → 记下差异，稍后一并纠正
      if (planCostType && row.costType && String(row.costType) !== planCostType) {
        it.costTypeChange = {
          from: String(row.costType), fromName: row.costTypeName || null,
          to: planCostType, toName: picked ? picked.name : null,
          subjectCode: plan.subjectCode, subjectName: plan.subjectName || null,
        };
      }

      const samePeriodNo = String(row.bookPeriod || '') === wantPeriod && String(row.bookNo || '').trim() === wantNo;
      if (samePeriodNo && !it.costTypeChange) {
        it.result = 'already';
        out.summary.already++;
        out.items.push(it);
        continue;
      }

      const costType = planCostType || (row.costType ? String(row.costType) : null);
      if (!costType) {
        it.result = 'failed';
        it.message = plans.costSubjects.length > 1
          ? `这张票没有单据关系，凭证里又有 ${plans.costSubjects.length} 个成本科目（${plans.costSubjects.join(' / ')}），定不了费用类型；请先在易税提交页选一次`
          : '算不出这张票的易税费用类型（凭证借方科目对不上费用类型树）；请先在易税提交页选一次';
        out.summary.failed++;
        out.items.push(it);
        continue;
      }
      if (planCostType) {
        it.costTypeFrom = plan.docNo
          ? `单据 ${plan.docNo} 记账科目 ${plan.subjectCode} → 费用类型 ${planCostType} ${picked.name || ''}`.trim()
          : `凭证成本科目 ${plan.subjectCode} → 费用类型 ${planCostType} ${picked.name || ''}`.trim();
      }

      // ---- 易税还没算过抵扣额：提交前先算，否则易税会直接拒「缺少抵扣额」----
      // 2026-11-06 用户第 1 条实测：T0 形式发票税额恒 0，易税没算过就不让提交。
      if (row.deductionCents == null) {
        const pvSt = (isDeductibleType(inv.invoice_type) && Number(inv.tax_cents || 0) > 0) ? '1' : '0';
        it.deductionFill = { willCompute: true, selectType: pvSt, ...(pvSt === '0' && isPreferNonDeductible(inv.invoice_type) && Number(inv.tax_cents || 0) > 0 ? { fallbackSelectType: '1' } : {}) };
        if (apply) {
          // 算不出来也让 bookKeep 试一次：易税若已有抵扣记录就能过，过不了再报明确原因
          try {
            await doDeduction({ invType: inv.invoice_type, taxCents: inv.tax_cents, ysInvoiceId: row.ysInvoiceId || inv.yishui_id });
            row = await ysRowOf(inv.invoice_no, ysCfg.proId, row.ysInvoiceId);
            it.deductionFill.after = row ? row.deductionCents : null;
          } catch (e) {
            it.deductionFill.error = e.message;
          }
        }
      }

      const body = {
        bookPeriod: wantPeriod,
        costType: String(costType),
        bookNo: wantNo,
        bookNum: 1,
        params: { Ids: [String(row.ysInvoiceId)] },
      };
      // 勾选票（专票/可抵扣票种）税额>0 必须带费用类型 2 = 进项税额；90 回退按可抵扣且易税已给正抵扣额时同样带
      if ((isDeductibleType(inv.invoice_type) && Number(inv.tax_cents || 0) > 0)
        || (isPreferNonDeductible(inv.invoice_type) && Number(row.deductionCents || 0) > 0)) body.costId = '277';
      it.send = body;

      if (!apply) {
        it.result = 'preview';
        out.summary.willWrite++;
        out.items.push(it);
        continue;
      }

      await ysapi.ysJson('/invoice/invoice4submit/bookKeep', { method: 'POST', body, timeout: 60000 });
      const back = await ysRowOf(inv.invoice_no, ysCfg.proId, row.ysInvoiceId);
      it.after = back ? { status: back.operateStatus, bookPeriod: back.bookPeriod, bookNo: back.bookNo, costType: back.costType || null, costTypeName: back.costTypeName || null } : null;
      if (!back || String(back.bookPeriod || '') !== wantPeriod || String(back.bookNo || '').trim() !== wantNo) {
        it.result = 'failed';
        it.message = '提交返回成功，但回读期间/号不一致，需人工核对';
        out.summary.failed++;
        out.items.push(it);
        continue;
      }
      // 费用类型也要回读：写进去的是不是这张票的科目，不认 200
      if (planCostType && back.costType && String(back.costType) !== planCostType) {
        it.result = 'failed';
        it.message = `期间与号已写入，但费用类型回读是 ${back.costTypeName || back.costType}（应为 ${picked.name || planCostType}），需人工核对`;
        out.summary.failed++;
        out.items.push(it);
        continue;
      }
      applyRow(v.book, back);
      // 重复 bookKeep 会把已验收（15）打回 10，易税却保留验收人/验收日期；
      // 残留会让后续验收被易税判「数据重复」直接拒，这里顺手清干净。
      if (String(back.operateStatus || '') === '10' && back.acceptor) {
        try {
          it.acceptorCleared = await clearAcceptanceZombie(inv.invoice_no, ysCfg.proId, it.sourceInvoiceId);
        } catch (e) {
          it.acceptorCleared = false;
          it.acceptorError = e.message;
        }
        if (it.acceptorCleared) out.summary.acceptorCleared++;
        else it.message = '易税仍残留验收人（' + (back.acceptor || '') + '），验收会判重复，需在易税取消验收后再验收';
      }
      it.result = 'done';
      out.summary.done++;
      if (it.costTypeChange) out.summary.costFixed++;
      out.items.push(it);
    } catch (e) {
      it.result = 'failed';
      it.message = e.message;
      out.summary.failed++;
      out.items.push(it);
    }
  }

  if (apply) {
    const invoiceIds = [...new Set(out.items.map(x => x.invoiceId).filter(Boolean))];
    for (const invoiceId of invoiceIds) {
      const hadDone = out.items.some(x => x.invoiceId === invoiceId && x.result === 'done');
      syncWritebackRelation(invoiceId, id, wantPeriod, wantNo, hadDone);
    }
    // 单据侧状态跟着变（易税回写是闭环第 6 项）
    const oaIds = all('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?', [id]).map(x => x.oa_id);
    if (oaIds.length) statusService.refreshPage({ docIds: oaIds, apply: true });
    audit.logOperation({
      operationType: p.opType || 'yishui_writeback', objectType: 'voucher', objectId: id,
      before: null,
      after: { target: out.target, done: out.summary.done, failed: out.summary.failed, costFixed: out.summary.costFixed },
      operator: p.operator || 'web',
    });
  }
  out.ok = out.summary.failed === 0;
  if (out.summary.costFixed) {
    out.note = `同时纠正了 ${out.summary.costFixed} 张票的易税费用类型（按各自记账科目，不再统一套凭证第一行）`;
  }
  return out;
}

/**
 * 提交易税（2026-11-06，用户第 1 条）
 *
 * 起因：凭证详情把「票在易税还没提交」写成了「打印上交清单交税务会计认证」，
 * 用户裁定两件事必须分开：
 *   - 上交（把票给税务会计）→ 只在发票中心「未认证台账」里做，凭证详情不出现
 *   - 提交易税（易税侧 operate_status 05 → 10/15/20）→ 凭证详情里就该给这个按钮
 *
 * 实现上就是「只对未提交的票跑 bookKeep」，复用 writebackVoucher：
 * 期间+号取本地 ncc_voucher；费用类型按**这张票自己的记账科目**推（同回写口径）。
 * 已提交（10/15/20）的票**不在本次范围内**，避免提交顺手把期间/号改了；
 * 但会顺手体检一下它们的费用类型是否与记账科目相符，不符就在这里指出来（纠正走「回写易税」）。
 */
async function submitVoucher(p = {}) {
  const id = Number(p.voucherId);
  const apply = p.apply === true;
  const v = get('SELECT * FROM ncc_voucher WHERE id=?', [id]);
  if (!v) throw Object.assign(new Error(`凭证不存在：${id}`), { code: 'NOT_FOUND' });

  const rows = all(`SELECT i.invoice_no, i.invoice_type,
      l.id line_id, l.source_invoice_id, l.operate_status, l.amount_tax_cents
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    LEFT JOIN yishui_invoice_line l ON l.inv_no=i.invoice_no
      AND (IFNULL(l.source_invoice_id,'')<>''
        OR NOT EXISTS (SELECT 1 FROM yishui_invoice_line x
          WHERE x.inv_no=i.invoice_no AND IFNULL(x.source_invoice_id,'')<>''))
    WHERE r.voucher_id=? ORDER BY i.id,l.id DESC`, [id]);
  const logical = [], seen = new Set();
  for (const r of rows) {
    const key = r.source_invoice_id
      ? `${r.invoice_no}|id:${r.source_invoice_id}`
      : `${r.invoice_no}|legacy:${r.amount_tax_cents || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    logical.push(r);
  }
  const targets = [];
  for (const r of logical) {
    if (r.line_id && SUBMITTED.includes(String(r.operate_status))) continue;
    targets.push({ invNo: r.invoice_no, sourceInvoiceId: r.source_invoice_id || null });
  }

  if (!targets.length) {
    // 没有待提交的票：仍做一遍只读体检，把「易税费用类型 ≠ 记账科目」的票捞出来提示
    let mismatch = [];
    try {
      const dry = await writebackVoucher({ voucherId: id, apply: false });
      mismatch = (dry.items || []).filter(x => x.costTypeChange)
        .map(x => `${x.invNo}：易税 ${x.costTypeChange.fromName || x.costTypeChange.from} → 应为 ${x.costTypeChange.toName || x.costTypeChange.to}`);
    } catch (e) { mismatch = []; }
    return {
      ok: true, apply, action: 'submit-yishui', voucherId: id, pending: 0,
      voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
      message: mismatch.length
        ? `关联发票已全部在易税提交，但有 ${mismatch.length} 张票的费用类型与记账科目不符：${mismatch.join('；')}。点「回写易税」可纠正（期间与号不变）`
        : '关联发票已全部在易税提交，无需操作',
      costTypeMismatch: mismatch, items: [],
      summary: { total: 0, willWrite: 0, already: 0, done: 0, failed: 0, costFixed: 0 },
    };
  }

  const r = await writebackVoucher({
    voucherId: id, apply, targets, onlyUnsubmitted: true,
    operator: p.operator, opType: 'yishui_submit',
  });
  return { ...r, action: 'submit-yishui', pending: targets.length };
}

/**
 * 刷新易税状态（2026-11-06 用户第 3 条）
 *
 * 场景：票是在易税页面里手工「采集 / 提交 / 验收」的，工作台本地明细还停在旧状态，
 * 凭证环节链就仍判成「待提交易税」，看着像提交没生效。这里按票号回查易税，
 * 把最新状态（含期间、号、抵扣额）落回本地，然后重算该凭证关联单据的状态。
 *
 * 只读易税、写本地，不改易税；`apply !== true` 只回「本地现值 → 易税现值」。
 */
async function refreshVoucher(p = {}) {
  const id = Number(p.voucherId);
  const v = get('SELECT * FROM ncc_voucher WHERE id=?', [id]);
  if (!v) throw Object.assign(new Error(`凭证不存在：${id}`), { code: 'NOT_FOUND' });
  const ysCfg = ysCfgOf(v.book);

  const invs = all(`SELECT i.id, i.invoice_no, i.invoice_type, i.total_cents, i.tax_cents
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.voucher_id=? ORDER BY i.id`, [id]);

  const out = {
    ok: true, apply: p.apply === true, action: 'refresh-yishui', voucherId: id,
    voucher: `${v.fiscal_year || ''}年${v.period}期第${v.voucher_no}号`,
    items: [],
    summary: { total: 0, invoiceTotal: invs.length, changed: 0, same: 0, absent: 0, failed: 0 },
  };

  for (const inv of invs) {
    let rows;
    try { rows = await ysRowsOf(inv.invoice_no, ysCfg.proId); }
    catch (e) {
      out.items.push({ invoiceId: inv.id, invNo: inv.invoice_no, result: 'failed', message: e.message });
      out.summary.failed++;
      continue;
    }
    if (!rows.length) {
      out.items.push({ invoiceId: inv.id, invNo: inv.invoice_no, result: 'absent',
        message: '易税里查不到这张票（可能只在本地登记过，还没录入易税）' });
      out.summary.absent++;
      continue;
    }
    const remoteTotal = rows.reduce((s, r) => s + Number(r.total || 0), 0);
    const mismatch = remoteTotal !== Number(inv.total_cents)
      ? { localCents: Number(inv.total_cents), yishuiCents: remoteTotal, lineCount: rows.length } : null;
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const sourceId = row.ysInvoiceId || null;
      const it = { invoiceId: inv.id, invNo: inv.invoice_no, sourceInvoiceId: sourceId,
        lineTotalCents: row.total, result: 'same', before: null, after: null };
      try {
        const local = sourceId
          ? get(`SELECT operate_status,book_period,book_no,amount_tax_cents FROM yishui_invoice_line
              WHERE source_invoice_id=?`, [sourceId])
          : get(`SELECT operate_status,book_period,book_no,amount_tax_cents FROM yishui_invoice_line
              WHERE inv_no=? AND IFNULL(source_invoice_id,'')='' AND IFNULL(amount_tax_cents,0)=?
              ORDER BY id DESC LIMIT 1`, [inv.invoice_no, Number(row.total || 0)]);
        it.before = local ? {
          status: local.operate_status, label: labels.yishui(local.operate_status),
          bookPeriod: local.book_period, bookNo: local.book_no, totalCents: local.amount_tax_cents,
        } : null;
        it.after = {
          status: row.operateStatus, label: labels.yishui(row.operateStatus),
          bookPeriod: row.bookPeriod || null, bookNo: row.bookNo || null, totalCents: row.total,
        };
        // 拆行票比较整票合计；同额两行不会各自误报一次差额。
        if (idx === 0 && mismatch) it.amountMismatch = mismatch;
        if (p.apply === true) applyRow(v.book, row);
        const same = String(it.before && it.before.status || '') === String(row.operateStatus || '')
          && String(it.before && it.before.bookPeriod || '') === String(row.bookPeriod || '')
          && String(it.before && it.before.bookNo || '') === String(row.bookNo || '')
          && Number(it.before && it.before.totalCents) === Number(row.total);
        it.result = same ? 'same' : 'changed';
        out.summary[same ? 'same' : 'changed']++;
        out.summary.total++;
        out.items.push(it);
      } catch (e) {
        it.result = 'failed';
        it.message = e.message;
        out.summary.failed++;
        out.summary.total++;
        out.items.push(it);
      }
    }
  }

  if (p.apply === true) {
    const oaIds = all('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?', [id]).map(x => x.oa_id);
    if (oaIds.length) statusService.refreshPage({ docIds: oaIds, apply: true });
    audit.logOperation({
      operationType: 'yishui_refresh', objectType: 'voucher', objectId: id,
      before: null,
      after: { changed: out.summary.changed, same: out.summary.same, absent: out.summary.absent },
      operator: p.operator || 'web',
    });
  }
  out.note = out.summary.absent
    ? `有 ${out.summary.absent} 张票易税里查不到，先确认是不是还没录入易税`
    : (out.summary.changed ? `已按易税最新状态更新 ${out.summary.changed} 行明细` : '本地状态与易税一致，没有变化');
  return out;
}

/**
 * 重新回写（2026-11-10 用户第 8 条）：纠正「易税费用类型与记账科目不一致」的票
 *
 * 用户口径：点一下按钮，对不一致的票走完五步——
 *   ① 取消验收（15→10，原状态 15 才做）  ② 取消提交（10/15→05，会清空费用类型/期间/号/抵扣额）
 *   ③ 重新计算抵扣额（doDeduction 同口径）  ④ 重新提交科目（bookKeep，按这张票自己的记账科目）
 *   ⑤ 原状态是 15 的恢复验收（回到 15；原本 10 的保持 10）
 *
 * 铁律（与 tools/costtype_fix.js 同一套，那段实测踩出来的）：
 *   - 每步回读 listinfo 校验，不信 200；任一步失败该票即停，其余票继续
 *   - 取消提交会清空抵扣额，不补算 bookKeep 直接拒「请先计算抵扣额」
 *   - 已认证（20/25）与认证中（18/19）的票绝不碰 —— 证书状态动不了
 *   - 目标费用类型仍按 subjectByInvoiceNo（票→单→科目→费用类型树）推，不猜
 *   - 步间 1s、票间 1.5s 节流；单凭证票少，不必像批量脚本那样 4s
 */
async function rewriteVoucher(p = {}) {
  const id = Number(p.voucherId);
  const apply = p.apply === true;
  const v = get('SELECT * FROM ncc_voucher WHERE id=?', [id]);
  if (!v) throw Object.assign(new Error(`凭证不存在：${id}`), { code: 'NOT_FOUND' });
  const ysCfg = ysCfgOf(v.book);
  if (!ysCfg.proId) throw Object.assign(new Error(`账簿 ${v.book} 没配易税项目 id`), { code: 'BOOK_NCC_UNCONFIGURED' });

  const wantPeriod = periodOf(v);
  const wantNo = String(v.voucher_no);

  let invs = all(`SELECT i.id, i.invoice_no, i.invoice_type, i.tax_cents, i.yishui_id
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.voucher_id=? ORDER BY i.id`, [id]);
  if (Array.isArray(p.invoices) && p.invoices.length) {
    const set = new Set(p.invoices.map(String));
    invs = invs.filter(i => set.has(i.invoice_no));
  }

  const out = {
    ok: true, apply, version: VERSION, action: 'rewrite-yishui', voucherId: id,
    voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
    target: { bookPeriod: wantPeriod, bookNo: wantNo },
    items: [], summary: { total: 0, done: 0, skipped: 0, failed: 0 },
  };
  if (!invs.length) {
    out.ok = false;
    out.message = '本凭证没有关联发票，无需重新回写';
    return out;
  }
  const work = await buildRowWork(invs, ysCfg.proId, p);
  out.summary.total = work.length;
  if (!work.length) {
    out.message = '指定范围内没有可处理的易税明细行';
    return out;
  }

  const plans = subjectByInvoiceNo(id);
  const planOf = (invNo) => {
    const hit = plans.byInvoice.get(String(invNo));
    if (hit) return hit;
    if (plans.costSubjects.length === 1) {
      return { subjectCode: plans.costSubjects[0], subjectName: '', resolvedBy: 'voucher_single_cost' };
    }
    return null;
  };

  for (const w of work) {
    const inv = w.inv;
    const it = { invoiceId: inv.id, invNo: inv.invoice_no, type: inv.invoice_type,
      sourceInvoiceId: (w.row && w.row.ysInvoiceId) || w.targetId || null,
      lineTotalCents: w.row ? w.row.total : null,
      steps: [], result: 'skip', message: null };
    try {
      if (w.fetchError) throw w.fetchError;
      if (w.missingTarget) throw new Error(`易税当前明细里找不到指定行 ${w.targetId}，请先同步`);
      const plan = planOf(inv.invoice_no);
      let picked = null;
      if (plan && plan.subjectCode) {
        try { picked = await costMap.forSubject(plan.subjectCode); } catch (e) { picked = null; }
      }
      const wantCt = picked ? String(picked.costType) : null;
      if (!wantCt) {
        it.result = 'failed';
        it.message = plans.costSubjects.length > 1
          ? `这张票没有单据关系，凭证里又有 ${plans.costSubjects.length} 个成本科目（${plans.costSubjects.join(' / ')}），定不了目标费用类型`
          : '按记账科目推不出易税费用类型（科目码对不上费用类型树），请先在易税提交页选一次';
        out.summary.failed++;
        out.items.push(it);
        continue;
      }
      it.subject = { subjectCode: plan.subjectCode, subjectName: plan.subjectName || null, docNo: plan.docNo || null };
      it.costTypePlan = { costType: wantCt, costTypeName: picked.name || null };

      const row = w.row;
      if (!row) {
        it.result = 'failed';
        it.message = inv.yishui_id || inv.collection_status === 'collected'
          ? '易税里查不到这张票：核对票号是否与易税一致'
          : '这张票还没采集到易税项目，先点「采集」再重新回写';
        it.needCollect = !(inv.yishui_id || inv.collection_status === 'collected');
        out.summary.failed++;
        out.items.push(it);
        continue;
      }
      if (!row.ysInvoiceId) throw new Error('易税当前行缺少 invoiceId，不能安全重新回写；请先同步明细');
      const ysId = String(row.ysInvoiceId);
      const orig = String(row.operateStatus || '');
      it.before = {
        status: orig, costType: row.costType || null, costTypeName: row.costTypeName || null,
        bookPeriod: row.bookPeriod, bookNo: row.bookNo, deductionCents: row.deductionCents,
      };
      if (!['05', '10', '15'].includes(orig)) {
        it.result = 'skipped';
        it.message = orig === '20' || orig === '25'
          ? '这张票在易税已认证/已转出，取消不了验收，不能自动改费用类型（需到易税人工处理）'
          : `易税状态 ${orig}（${labels.yishui(orig) || '其他'}）不在可重写范围（05/10/15）`;
        out.summary.skipped++;
        out.items.push(it);
        continue;
      }
      if (row.costType && String(row.costType) === wantCt
        && String(row.bookPeriod || '') === wantPeriod && String(row.bookNo || '').trim() === wantNo) {
        it.result = 'skipped';
        it.message = '费用类型与记账科目已一致，无需重新回写';
        out.summary.skipped++;
        out.items.push(it);
        continue;
      }

      // 预演：只列将执行的步骤，不发任何写请求（2026-11-10 写操作默认 dry-run 铁律）
      if (!apply) {
        it.result = 'skip';
        it.steps = [
          ...(orig === '15' ? [{ label: '取消验收（15→10）' }] : []),
          ...(orig === '15' || orig === '10' ? [{ label: '取消提交（→05，会清空费用类型/期间/号/抵扣额）' }] : []),
          { label: row.deductionCents == null ? '重新计算抵扣额' : '抵扣额已存在，跳过补算' },
          { label: `重新提交科目 → ${picked.name || wantCt}（期间 ${wantPeriod} 第 ${wantNo} 号不动）` },
          ...(orig === '15' ? [{ label: '恢复验收（→15）' }] : []),
        ];
        out.items.push(it);
        continue;
      }

      const post = async (pathname, body, label) => {
        const j = await ysapi.ysJson(pathname, { method: 'POST', body, timeout: 60000 });
        it.steps.push({ label, request: { path: pathname, body }, response: { code: j.code, msg: j.msg } });
        return j;
      };
      /** 每步回读校验：不认 200，只认易税现值 */
      const readBack = async (expect, failMsg) => {
        await sleep(1000);
        const a = await ysRowOf(inv.invoice_no, ysCfg.proId, ysId);
        const last = it.steps[it.steps.length - 1];
        if (last) last.after = a && { status: a.operateStatus, costType: a.costType || null, deductionCents: a.deductionCents };
        if (!expect(a)) throw new Error(failMsg(a));
        return a;
      };

      // ① 取消验收（原状态 15 才做）
      if (orig === '15') {
        await post('/invoice/acceptance/cancel', [ysId], '取消验收');
        await readBack(a => a && a.operateStatus !== '15', a => `取消验收后回读仍为 ${a && a.operateStatus}，停止`);
      }
      // ② 取消提交（10/15 → 05；已是 05 直接跳过）
      if (orig === '15' || orig === '10') {
        await post('/invoice/invoice4submit/cancel', [ysId], '取消提交');
        await readBack(a => a && !SUBMITTED.includes(String(a.operateStatus)),
          a => `取消提交后回读仍是 ${a && a.operateStatus}，停止`);
      }
      // ③ 补算抵扣额（取消提交会清空，否则 bookKeep 拒「请先计算抵扣额」）
      let dedAfter = null;
      {
        const a = await ysRowOf(inv.invoice_no, ysCfg.proId, ysId);
        if (a == null || a.deductionCents == null) {
          const dd = await doDeduction({ invType: inv.invoice_type, taxCents: inv.tax_cents, ysInvoiceId: ysId });
          it.steps.push({ label: '重新计算抵扣额', request: { selectType: dd && dd.fellBack ? '1' : ((isDeductibleType(inv.invoice_type) && Number(inv.tax_cents || 0) > 0) ? '1' : '0'), ...(dd && dd.fellBack ? { fallback: true } : {}) } });
          const b = await readBack(b => b && b.deductionCents != null, b => '补算抵扣额后仍为空，停止');
          dedAfter = b && b.deductionCents != null ? Number(b.deductionCents) : null;
        } else {
          dedAfter = a.deductionCents == null ? null : Number(a.deductionCents);
          it.steps.push({ label: '抵扣额已存在，跳过补算', after: { deductionCents: a.deductionCents } });
        }
      }
      // ④ 重新提交科目（bookKeep，目标费用类型 + 原期间/号）
      const body = {
        bookPeriod: wantPeriod, costType: wantCt, bookNo: wantNo, bookNum: 1,
        params: { Ids: [ysId] },
      };
      if ((isDeductibleType(inv.invoice_type) && Number(inv.tax_cents || 0) > 0)
        || (isPreferNonDeductible(inv.invoice_type) && Number(dedAfter || 0) > 0)) body.costId = '277';
      await post('/invoice/invoice4submit/bookKeep', body, '重新提交科目');
      let back = await readBack(
        a => a && String(a.costType || '') === wantCt
          && String(a.bookPeriod || '') === wantPeriod && String(a.bookNo || '').trim() === wantNo,
        a => `重新提交后回读费用类型 ${a && (a.costTypeName || a.costType)} / 期间号 ${a && a.bookPeriod}/${a && a.bookNo}，与目标不符`,
      );
      // ⑤ 原状态 15 的恢复验收；落库必须取恢复后的最终行，不能仍保存中间的 10。
      if (orig === '15') {
        await post('/invoice/acceptance/accept', { invoiceIds: [ysId] }, '恢复验收');
        back = await readBack(a => a && a.operateStatus === '15', a => `恢复验收后回读为 ${a && a.operateStatus}（应为 15）`);
      }

      applyRow(v.book, back);
      it.result = 'done';
      it.after = { status: back.operateStatus, costType: back.costType || null, costTypeName: back.costTypeName || null };
      out.summary.done++;
      out.items.push(it);
      await sleep(1500);
    } catch (e) {
      it.result = 'failed';
      it.message = e.message;
      out.summary.failed++;
      out.items.push(it);
    }
  }

  if (apply) {
    const invoiceIds = [...new Set(out.items.map(x => x.invoiceId).filter(Boolean))];
    for (const invoiceId of invoiceIds) {
      const hadDone = out.items.some(x => x.invoiceId === invoiceId && x.result === 'done');
      syncWritebackRelation(invoiceId, id, wantPeriod, wantNo, hadDone);
    }
    const oaIds = all('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?', [id]).map(x => x.oa_id);
    if (oaIds.length) statusService.refreshPage({ docIds: oaIds, apply: true });
    audit.logOperation({
      operationType: 'yishui_rewrite', objectType: 'voucher', objectId: id,
      before: null,
      after: {
        target: out.target, done: out.summary.done, skipped: out.summary.skipped, failed: out.summary.failed,
        items: out.items.map(x => ({ invNo: x.invNo, result: x.result, to: (x.costTypePlan || {}).costTypeName || null })),
      },
      operator: p.operator || 'web',
    });
  }
  out.ok = out.summary.failed === 0;
  return out;
}

module.exports = {
  docAction, writebackVoucher, submitVoucher, refreshVoucher, rewriteVoucher,
  subjectByInvoiceNo, doDeduction, VERSION, periodOf, isDeductibleType, isPreferNonDeductible,
};
