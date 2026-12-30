'use strict';
// 配置校验 · 发票与税务：可抵扣票种（D2）、易税状态（D3）、购买方白名单、发票匹配（F-374/F-375/F-285）、发票模板 D5
const { req, same } = require('./_util');

/** 启动期基础校验：deduction / yishui-status / invoice-buyer */
function validate(c) {
  const d = c.rules.deduction;
  req(Array.isArray(d.deductibleTypes) && d.deductibleTypes.length, 'deduction.deductibleTypes 必填');
  req(!d.deductibleTypes.includes('04') && !d.deductibleTypes.includes('10'), 'D2：04/10 普票不得列为可抵扣');

  const ys = c.rules.yishuiStatus;
  req(ys && ys.codes && ys.codes['10'] && ys.codes['15'] && ys.codes['20'], 'yishui-status.json 必须含 10/15/20');

  const ib = c.rules.invoiceBuyer;
  req(JSON.stringify(ib.allowKeywords) === JSON.stringify(['示例建工集团有限公司']), 'F-333：购买方只认示例建工集团有限公司');
  req((ib.allowTaxNos || []).includes('ID0045'), 'F-333：购买方税号白名单缺失');
}

/** D2：可抵扣票种 */
function p2D2(c) {
  const d = c.rules.deduction;
  req(same(d.deductibleTypes, ['01', '08', '31', '51', '61', '88', 'M0']), 'D2：可抵扣票种必须为 01/08/31/51/61/88/M0');
  req(['04', '10'].every(x => (d.nonDeductibleTypes || []).includes(x)), 'D2：04/10 必须列入 nonDeductibleTypes');
  req(d.deductibleTypes.every(x => !d.nonDeductibleTypes.includes(x)), 'D2：可抵扣与不可抵扣票种不得重叠');
  // 2026-12-27：优先不抵扣票种（90）必须是不可抵扣清单子集，且与可抵扣清单互斥
  const pref = d.preferNonDeductibleTypes || [];
  req(Array.isArray(pref) && pref.length > 0 && pref.every(x => d.nonDeductibleTypes.includes(x)),
    'D2：preferNonDeductibleTypes 必须是非空数组且为 nonDeductibleTypes 子集（90 先按不抵扣过易税）');
  req(pref.every(x => !d.deductibleTypes.includes(x)), 'D2：preferNonDeductibleTypes 不得与可抵扣票种重叠');
}

/** D3：易税已提交状态唯一来源 yishui-status.json */
function p2D3(c) {
  const r = c.rules;
  req(same((r.yishuiStatus.submitted || []).map(String), ['10', '15', '20']), 'D3：yishui-status.json#submitted 必须为 [10,15,20]');
  const groups = {
    collected: ['collected', 'submitted', 'accepted', 'certifying', 'certified', 'transferred'],
    canDeduct: ['saved', 'collected'],
  };
  for (const [key, stages] of Object.entries(groups)) {
    const codes = r.yishuiStatus[key];
    req(Array.isArray(codes) && codes.length === stages.length &&
      codes.every(code => typeof code === 'string' && Object.hasOwn(r.yishuiStatus.codes || {}, code)) &&
      stages.every(stage => codes.some(code => r.yishuiStatus.codes[code]?.stage === stage)),
    `yishui-status.json#${key} 须使用已登记的状态码且每个适用阶段恰好出现一次`);
  }
  req(!('submittedStatuses' in (r.compare.purchase || {})), 'D3：compare.json 不得再有自己的 submittedStatuses（唯一来源 yishui-status.json）');
}

/** D5：发票模板税金不得按比例拆附加税 / 不得 9% 倒算 */
function p2D5Template(c) {
  const t = c.templates;
  const taxFrom = ((t.invoice.groups || {}).tax || {}).lines || [];
  req(taxFrom.every(l => !/_x0\d|surtax_rest/.test(l.amountFrom)), 'D5：invoice.json 税金凭证不得再按比例拆附加税');
  req(!JSON.stringify(t.invoice).includes('1.09'), 'D5/F-227：invoice.json 不得出现 9% 倒算口径');
}

/** F-374 / F-375 / F-285：发票匹配（三项、T0 形式票、期间范围、去重、子表逐行配对） */
function p2InvoiceMatch(c) {
  const r = c.rules;
  const books = c.books.books;
  // 发票三项匹配
  req(same(r.invoiceMatch.keys, ['invoiceNo', 'invoiceDate', 'sellerTaxNo']), '发票匹配必须为 发票号+开票日期+销方税号 三项');
  // F-374：T0 形式发票口径（11-25 16:36 裁决，17:01 二次修订）——票号/keepNo + 金额（整数分严格相等），proId 取命中明细行且须在 books.json 白名单
  const fm = r.invoiceMatch.formal;
  req(fm && typeof fm === 'object', 'F-374：invoice-match.json 缺 formal（T0 形式发票口径）');
  req(same(fm.invoiceTypes, ['T0']), 'F-374：formal.invoiceTypes 只能是 [T0]（普通票不得借形式票口径绕开销方税号）');
  req(fm.invoiceTypes.every(x => !r.deduction.deductibleTypes.includes(x)), 'F-374：可抵扣票种不得列入 formal.invoiceTypes');
  // 11-25 17:01 二次修订：proId 不再是发票侧键，取命中明细行自身 pro_id，白名单唯一来源 books.json
  req(same(fm.keys, ['invoiceNo', 'amountCents']), 'F-374（17:01 修订）：T0 发票侧键必须为 票号/keepNo + 金额（proId 取自命中明细行，不再从 OA/凭证推导）');
  req(fm.invoiceNoField === 'invoiceNo' && fm.amountKey === 'amountCents' && same(fm.candidateNoFields, ['invoiceNo', 'keepNo']), 'F-374：T0 票号须对候选 票号/keepNo 比对，金额键为 amountCents（整数分）');
  req(fm.amountToleranceCents === 0, '零容差：invoice-match.json#formal.amountToleranceCents 必须为 0');
  req(fm.requireSellerTaxNo === false, 'F-374：T0 口径不要求销方税号');
  req(fm.noCandidate === 'manual' && fm.multiMatch === 'manual', 'F-374：T0 零候选/多候选必须转人工');
  const fp = fm.proId || {};
  req(fp.from === 'candidate' && fp.candidateField === 'proId', 'F-374（17:01 修订）：T0 proId 必须取自命中易税明细行（formal.proId.from=candidate, candidateField=proId）');
  req(fp.whitelist && fp.whitelist.source === 'books.json' && fp.whitelist.path === 'books[].yishui.proId', 'F-374（17:01 修订）：T0 proId 白名单来源必须是 books.json#books[].yishui.proId');
  req(!JSON.stringify(fm).includes('"proIds"') && !Array.isArray(fp.whitelist.values), 'F-374（17:01 修订）：invoice-match.json 不得自列 proId 白名单（唯一来源 books.json）');
  const wlIds = c.books.books.map(b => String((b.yishui || {}).proId || ''));
  req(wlIds.length === books.length && wlIds.every(x => /^\d+$/.test(x)) && new Set(wlIds).size === books.length, 'F-374（17:01 修订）：books.json 每本账簿 yishui.proId 必须齐全且互不相同');
  req(typeof fp.linkedField === 'string' && fp.linkedField && fp.linkedConflict === 'manual', 'F-374（17:01 修订）：关联 OA/凭证 proId 与明细行不一致必须转人工（formal.proId.linkedConflict=manual）');
  const fn0 = fm.invoiceNo || {};
  // 11-25 17:14 三次修订：放开 T0 票号格式限制，逐字（去首尾空白）比对易税 inv_no/keep_no；明显无效值走配置黑名单
  req(fn0.compare === 'exact_trim', 'F-374（17:14 修订）：T0 票号必须逐字比对（formal.invoiceNo.compare=exact_trim，仅去首尾空白、不做模糊）');
  req(!('pattern' in fn0), 'F-374（17:14 修订）：T0 票号已放开格式限制，formal.invoiceNo 不得再配 pattern');
  req(Array.isArray(fn0.blacklist) && ['0', ''].every(x => fn0.blacklist.includes(x)) && fn0.blacklist.every(x => typeof x === 'string' && x === x.trim()), 'F-374（17:14 修订）：formal.invoiceNo.blacklist 必须含 "0" 与空串（且为去首尾空白后的值）');
  req(fn0.invalid === 'manual', 'F-374：T0 黑名单票号必须转人工');
  req((r.invoiceMatch.invalidInvoiceNos || []).includes('0'), 'F-374（17:01 修订）：票号“0”必须列入 invalidInvoiceNos');
  // 11-25 17:14 三次修订：按账簿起始期间排除历史票（范围外·不处理，不是阻断、不计入转人工、不进异常中心）
  const ps = fm.periodScope || {};
  req(ps.books && ps.books.source === 'books.json' && ps.books.path === 'books' && ps.books.proIdField === 'yishui.proId', 'F-374（17:14 修订）：periodScope 账簿来源必须是 books.json#books（按 yishui.proId 对应命中行）');
  req(ps.start && ps.start.field === 'periodFrom' && ps.start.fallback && ps.start.fallback.field === 'fiscalYears' && ps.start.fallback.pick === 'min' && ps.start.fallback.month === '01',
    'F-374（17:14 修订）：账簿起点必须取 periodFrom，缺则取 fiscalYears 最小年份的 01 期');
  req(Array.isArray(ps.invoicePeriod) && ps.invoicePeriod.length === 2 && ps.invoicePeriod[0].side === 'candidate' && ps.invoicePeriod[0].field === 'bookPeriod'
    && ps.invoicePeriod[1].side === 'invoice' && ps.invoicePeriod[1].field === 'invoiceDate', 'F-374（17:14 修订）：票期间必须先取易税命中行 book_period、缺则取开票日期所在月');
  req(ps.status && ps.status !== 'manual' && ps.status !== 'blocked' && ps.status !== 'matched' && ps.blocking === false && ps.countAsManual === false && ps.exceptionCenter === false,
    'F-374（17:14 修订）：范围外必须是单独状态（不是阻断、不计入转人工、不进异常中心）');
  req(typeof ps.label === 'string' && ps.label && typeof ps.reason === 'string' && ps.reason && ps.missingPeriod === 'manual', 'F-374（17:14 修订）：periodScope.label/reason 必填，期间不可知必须转人工');
  let starts = null;
  try { starts = require('../../domain/rules/invoiceMatch').bookStarts(r, { books: c.books }); } catch (e) { req(false, `F-374（17:14 修订）：账簿起始期间解析失败：${e.message}`); }
  req(starts.length === books.length && starts.every(x => x.start), 'F-374（17:14 修订）：每本账簿都必须能解析出起始期间');
  const kyStart = starts.find(x => x.key === 'proj_d');
  if (kyStart) req(kyStart.start === '2026-07', `F-374（17:14 修订）/F-030：枫林起点必须为 2026-07（当前 ${kyStart.start || '缺'}）`);
  const dd = fm.dedupe || {};
  req(same(dd.keys, ['proId', 'keepNo', 'amountCents']) && dd.emptyFallback && dd.emptyFallback.keepNo === 'invoiceNo', 'F-285（17:01 修订）：T0 去重键必须为 (proId, keepNo 缺则 invoiceNo, amountCents)');
  req(dd.pick === 'latest' && dd.orderField === 'fetchedAt', 'F-285（17:01 修订）：同键多份抓取必须取 fetchedAt 最新（dedupe.pick=latest, orderField=fetchedAt）');
  req(dd.tie === 'manual' && dd.missingOrder === 'manual', 'F-285（17:01 修订）：最新抓取时间并列或缺抓取时间必须转人工');
  // 2026-12-22 F-374 四次修订（方案 B）：T0 一票多明细行必须走 OA 子表（补助明细表）逐行配对
  const ml = fm.multiLine || {};
  req(ml.enabled === true && typeof ml.subTable === 'string' && ml.subTable.trim() && typeof ml.categoryField === 'string' && ml.categoryField.trim()
    && typeof ml.amountField === 'string' && ml.amountField.trim() && Number.isInteger(ml.minLines) && ml.minLines >= 2
    && ml.requireSingleLinkedDoc === true && ml.matchBy === 'invoiceNo',
    'F-374（四次修订·方案B）：T0 一票多行必须启用子表逐行配对（formal.multiLine：enabled/subTable/categoryField/amountField/minLines>=2/requireSingleLinkedDoc/matchBy=invoiceNo）');
  // 2026-12-22 老表单兜底（formal.multiLine.legacyFallback）：CLFYBX 等老报销单无补助明细子表，按单据 ↔ 易税明细行合计配对
  const mlf = ml.legacyFallback;
  if (mlf) {
    req(mlf.enabled === true && Array.isArray(mlf.invoicePrefixes) && mlf.invoicePrefixes.length > 0
      && mlf.invoicePrefixes.every(x => typeof x === 'string' && x.trim()) && typeof mlf.requireLinkedDoc === 'boolean',
      'F-374 老表单兜底（formal.multiLine.legacyFallback）：invoicePrefixes 必填且 requireLinkedDoc 为布尔');
  }
}

/** F-375：普通票缺销方税号不得降级，阻断待补抓 */
function p2SellerTax(c) {
  const r = c.rules;
  const sm = r.invoiceMatch.sellerTaxMissing;
  req(sm && typeof sm === 'object', 'F-375：invoice-match.json 缺 sellerTaxMissing');
  req(sm.key === 'sellerTaxNo' && r.invoiceMatch.keys.includes(sm.key), 'F-375：sellerTaxMissing.key 必须为三项键中的 sellerTaxNo');
  req(sm.behavior === 'block' && sm.allowDegrade === false, 'F-375：普通票缺销方税号必须阻断（behavior=block）且不得降级（allowDegrade=false）');
  req(!('fallbackKeys' in sm) && !('fallbackKeys' in r.invoiceMatch), 'F-375：普通票不得配置降级键 fallbackKeys');
  req(typeof sm.flag === 'string' && sm.flag && typeof sm.candidateFlag === 'string' && sm.candidateFlag && sm.flag !== sm.candidateFlag, 'F-375：sellerTaxMissing.flag / candidateFlag 必填且不同');
  req(typeof sm.label === 'string' && sm.label, 'F-375：sellerTaxMissing.label 必填');
}

/** 2026-12-25 用户拍板：开票申请单逐张发票（票源/匹配窗口/票数上限），缺配置或非法即启动失败 */
function p2InvoiceTickets(c) {
  const it = c.rules.invoiceTickets;
  req(it && typeof it === 'object', 'invoice-ticket.json 必填（开票单逐张发票口径）');
  req(Number.isInteger(it.maxTicketsPerDoc) && it.maxTicketsPerDoc > 0, 'invoice-ticket.json#maxTicketsPerDoc 必须为正整数');
  req(Number.isInteger(it.maxCandidateTickets) && it.maxCandidateTickets >= it.maxTicketsPerDoc, 'invoice-ticket.json#maxCandidateTickets 必须为不小于 maxTicketsPerDoc 的整数');
  const w = it.dateWindow;
  req(w && Number.isInteger(w.beforeDays) && w.beforeDays >= 0 && Number.isInteger(w.afterDays) && w.afterDays >= 0, 'invoice-ticket.json#dateWindow.beforeDays/afterDays 必须为非负整数');
  req(Array.isArray(it.excludeSalesStates) && it.excludeSalesStates.every(x => typeof x === 'string' && x.trim()), 'invoice-ticket.json#excludeSalesStates 必须为字符串数组（易税销项作废状态码，唯一来源）');
}

function p2YishuiProjects(c) {
  const r = c.rules.yishuiProjects;
  const src = 'yishui-projects.json';
  req(r && /^【[^【】\s]+】$/.test(r.invoiceEntity), src + ' 必须指定完整的发票主体前缀');
  req(Array.isArray(r.books) && r.books.length, src + ' 缺少抓取账簿');
  const registry = new Map(c.books.books.map(b => [b.key, b]));
  const keys = new Set();
  const ids = new Set(c.books.books.map(b => Number(b.yishui.proId)));
  const names = new Set();
  function checkName(name) {
    const full = typeof name === 'string' && name.replace(/\s+/g, '');
    req(full && full.startsWith(r.invoiceEntity) && full !== r.invoiceEntity && !names.has(full),
      src + ' 发票项目须为同一主体下唯一的完整名称');
    names.add(full);
  }
  for (const entry of r.books) {
    const book = registry.get(entry?.key);
    req(book && !keys.has(entry.key), src + ' 账簿必须已登记且不重复');
    keys.add(entry.key);
    const id = Number(book.yishui.proId);
    req(Number.isSafeInteger(id) && id > 0 && String(id) === String(book.yishui.proId), src + ' 主项目号须能无损转为正整数');
    checkName(book.yishui.proName);
    req(entry.extraCosts === undefined || Array.isArray(entry.extraCosts), src + ' extraCosts 必须是数组');
    for (const extra of entry.extraCosts || []) {
      req(Number.isSafeInteger(extra?.proId) && extra.proId > 0 && !ids.has(extra.proId), src + ' 追加项目号无效或重复');
      ids.add(extra.proId);
      req(typeof extra.name === 'string' && extra.name.trim() && typeof extra.invoiceDetail === 'boolean',
        src + ' 追加成本项目须提供名称和 invoiceDetail 开关');
      if (extra.invoiceDetail) checkName(extra.name);
    }
  }
}

module.exports = { validate, p2D2, p2D3, p2D5Template, p2InvoiceMatch, p2SellerTax, p2InvoiceTickets, p2YishuiProjects };
