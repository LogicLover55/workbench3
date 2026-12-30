'use strict';
/**
 * 发票匹配与购买方校验（3.0 新增纯函数）
 *   - 普通票三项匹配：发票号 + 开票日期 + 销方税号（invoice-match.json#keys），三项全有且全等才算同一张票；多候选转人工
 *   - 号码为“0”、等于 OA 单号这类历史串配源头直接判为不可匹配
 *   - F-375（11-25 16:36 裁决）：普通票缺销方税号不降级 → blocked + 待补抓标记（invoice-match.json#sellerTaxMissing）；
 *     发票侧齐全而同号同日期的候选缺税号，同样阻断待补抓
 *   - F-374（11-25 16:36 裁决，17:01 二次修订）：形式发票（invoice-match.json#formal.invoiceTypes）按 票号/keepNo + 金额（整数分严格相等）匹配，
 *     proId 取命中易税明细行自身并须在 books.json 白名单；关联 OA/凭证推出的 proId 只作一致性校验（冲突转人工）；
 *     同组多份抓取取 fetchedAt 最新（F-285 修订）；零候选、去重后多候选、票号非法一律转人工
 *   - F-374 三次修订（11-25 17:14）：T0 票号不再做格式限制，与易税 inv_no/keep_no 逐字相同（仅去首尾空白）即可，
 *     只拒绝 formal.invoiceNo.blacklist 中的明显无效值；按账簿起始期间（books.json periodFrom，缺则 fiscalYears 最小年 + 配置月份）
 *     排除历史票：票期间取命中行 book_period，缺则取开票日期所在月，早于起点 → 单独状态“范围外·不处理”（formal.periodScope），
 *     不是阻断、不计入转人工
 *   - F-375 修订（12-03 用户裁决）：51 通行费/61 铁路客票/95 其他票据票面本身无销方税号，缺税号时按 票号+开票日期+金额
 *     （整数分严格相等）降级匹配（invoice-match.json#sellerTaxMissing.degrade），多候选仍转人工、零候选仍阻断待查
 *   - F-333：购买方只认 invoice-buyer.json 的白名单
 */
const { need, needArr, needObj, needStr, needInt, re, str, cents, RuleConfigError } = require('./_kit');

const VERSION = 'invoice-match-v3.5';
const W = 'invoice-match.json';

const norm = v => str(v).replace(/\s+/g, '').toUpperCase();
const PS = 'invoiceMatch.formal.periodScope';
/** 配置枚举值（模式名，不是业务口径） */
const MODE = { exactTrim: 'exact_trim', min: 'min', hit: 'hit', linked: 'linked', candidate: 'candidate', invoice: 'invoice' };

/** T0 票号比较口径：exact_trim = 仅去首尾空白、逐字相同（不改大小写、不去中间空白、不模糊） */
function formalNo(v, R) {
  const mode = needStr(R, 'invoiceMatch.formal.invoiceNo.compare', W);
  if (mode !== MODE.exactTrim) throw new RuleConfigError(`${W}#formal.invoiceNo.compare 不支持 ${mode}`);
  return str(v);
}

/** 是否走形式发票口径（票种取自配置） */
function isFormal(inv, R) {
  const types = needArr(R, 'invoiceMatch.formal.invoiceTypes', W).map(norm);
  return types.includes(norm(inv && (inv.invoiceType != null ? inv.invoiceType : inv.typeCode)));
}

/** 取普通票三项键；返回 {ok, key, missing[], reason} */
function keyOf(inv, R, opt = {}) {
  const keys = needArr(R, 'invoiceMatch.keys', W);
  const bad = needArr(R, 'invoiceMatch.invalidInvoiceNos', W).map(norm);
  const dLen = need(R, 'invoiceMatch.dateLength', W);
  const vals = {};
  for (const k of keys) vals[k] = k === 'invoiceDate' ? str(inv[k]).slice(0, dLen) : norm(inv[k]);
  const missing = keys.filter(k => !vals[k]);
  if (bad.includes(vals.invoiceNo)) return { ok: false, key: null, missing, reason: 'invoice_no_invalid' };
  const docNos = (opt.docNos || []).map(norm).filter(Boolean);
  if (vals.invoiceNo && docNos.includes(vals.invoiceNo)) return { ok: false, key: null, missing, reason: 'invoice_no_is_doc_no' };
  if (missing.length) return { ok: false, key: null, missing, reason: 'key_incomplete', vals };
  return { ok: true, key: keys.map(k => vals[k]).join('|'), missing: [], reason: 'ok', vals };
}

/** 形式发票单侧取值：票号/其余键归一化，金额键按整数分 */
function formalVals(o, R) {
  const keys = needArr(R, 'invoiceMatch.formal.keys', W);
  const amtKey = needStr(R, 'invoiceMatch.formal.amountKey', W);
  const vals = {};
  const noField = needStr(R, 'invoiceMatch.formal.invoiceNoField', W);
  for (const k of keys) vals[k] = k === amtKey ? (o[k] == null || str(o[k]) === '' ? null : cents(o[k], k)) : k === noField ? (formalNo(o[k], R) || null) : (norm(o[k]) || null);
  return vals;
}

/** 形式发票键：票号 + 金额（整数分）；票号去首尾空白后落在 formal.invoiceNo.blacklist（"0"、空串等明显无效值）即不可匹配；不再做格式限制（17:14） */
function formalKeyOf(inv, R) {
  const keys = needArr(R, 'invoiceMatch.formal.keys', W);
  const noField = needStr(R, 'invoiceMatch.formal.invoiceNoField', W);
  const bl = needArr(R, 'invoiceMatch.formal.invoiceNo.blacklist', W).map(str);
  const vals = formalVals(inv, R);
  const missing = keys.filter(k => vals[k] == null);
  if (bl.includes(formalNo(inv && inv[noField], R))) return { ok: false, missing, reason: 'invoice_no_invalid', vals };
  if (missing.length) return { ok: false, missing, reason: 'key_incomplete', vals };
  return { ok: true, missing: [], reason: 'ok', vals };
}

/**
 * F-375 修订（12-03）：票种豁免降级键（票号 + 开票日期 + 金额，金额整数分严格相等）
 *   仅用于 sellerTaxMissing.degrade.types 登记的票种；发票侧与候选侧同用本函数，缺任一键即不可比。
 */
function degradeKeyOf(o, R) {
  const D = needObj(R, 'invoiceMatch.sellerTaxMissing.degrade', W);
  const keys = needArr(R, 'invoiceMatch.sellerTaxMissing.degrade.keys', W);
  const amtKey = needStr(R, 'invoiceMatch.sellerTaxMissing.degrade.amountKey', W);
  const candAmt = needStr(R, 'invoiceMatch.sellerTaxMissing.degrade.candidateAmountField', W);
  const dLen = need(R, 'invoiceMatch.dateLength', W);
  const bl = needArr(R, 'invoiceMatch.formal.invoiceNo.blacklist', W).map(str);
  const vals = {};
  for (const k of keys) {
    if (k === amtKey) {
      const raw = o[k] != null ? o[k] : o[candAmt];
      vals[k] = raw == null || str(raw) === '' ? null : cents(raw, k);
    } else if (k === 'invoiceDate') vals[k] = str(o[k]).slice(0, dLen) || null;
    else vals[k] = str(o[k]) || null;
  }
  const missing = keys.filter(k => vals[k] == null);
  if (bl.includes(formalNo(o && o.invoiceNo, R))) return { ok: false, missing, reason: 'invoice_no_invalid', vals };
  if (missing.length) return { ok: false, missing, reason: 'key_incomplete', vals };
  return { ok: true, missing: [], reason: 'ok', key: keys.map(k => vals[k]).join('|'), vals };
}

/** proId 白名单：只认 formal.proId.whitelist 指向的 books.json 字段（调用方传入已校验的 cfg.books），不在规则层或本配置里列 proId */
function proIdWhitelist(R, opt) {
  const wl = needObj(R, 'invoiceMatch.formal.proId.whitelist', W);
  const [arrPath, subPath] = needStr(R, 'invoiceMatch.formal.proId.whitelist.path', W).split('[].');
  const books = need(opt || {}, 'books', `${W}#formal.proId.whitelist（需传入 ${wl.source}）`);
  const arr = needArr(books, arrPath, wl.source);
  return new Set(arr.map(b => norm(need(b, subPath, wl.source))).filter(Boolean));
}

/** F-285 修订：同 (proId, keepNo|invoiceNo, 金额) 的多份抓取只留 fetchedAt 最新一份；最新并列或缺抓取时间 → 该组不可取 */
function dedupeLatest(hits, R) {
  const D = needObj(R, 'invoiceMatch.formal.dedupe', W);
  const keys = needArr(R, 'invoiceMatch.formal.dedupe.keys', W);
  const fb = needObj(R, 'invoiceMatch.formal.dedupe.emptyFallback', W);
  const ord = needStr(R, 'invoiceMatch.formal.dedupe.orderField', W);
  const amtKey = needStr(R, 'invoiceMatch.formal.amountKey', W);
  const groups = new Map();
  for (const h of hits) {
    const k = keys.map(f => (f === amtKey ? String(cents(h[f], f)) : norm(h[f]) || (fb[f] ? norm(h[fb[f]]) : ''))).join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(h);
  }
  const kept = []; const stale = []; const ties = [];
  for (const [key, g] of groups) {
    if (g.length === 1) { kept.push(g[0]); continue; }
    if (g.some(h => !str(h[ord]))) { ties.push({ key, rows: g, why: D.missingOrder }); continue; }
    const s = [...g].sort((a, b) => (str(a[ord]) < str(b[ord]) ? 1 : str(a[ord]) > str(b[ord]) ? -1 : 0));
    if (str(s[0][ord]) === str(s[1][ord])) { ties.push({ key, rows: g, why: D.tie }); continue; }
    kept.push(s[0]); stale.push(...s.slice(1));
  }
  return { kept, stale, ties, groups: groups.size };
}

/**
 * 各账簿起始期间（17:14）：books.json 每本账簿取 start.field（periodFrom）；没有则取 start.fallback.field（fiscalYears）
 * 按 fallback.pick 取年份 + fallback.month；解析不出或不符合 periodPattern 即抛 RuleConfigError（不兜底）。
 * 返回 [{ key, label, proId, start, from }]，from 标明实际采用的来源。
 */
function bookStarts(R, opt) {
  const src = needStr(R, `${PS}.books.source`, W);
  const books = need(opt || {}, 'books', `${W}#formal.periodScope（需传入 ${src}）`);
  const arr = needArr(books, needStr(R, `${PS}.books.path`, W), src);
  const kf = needStr(R, `${PS}.books.keyField`, W);
  const lf = needStr(R, `${PS}.books.labelField`, W);
  const pf = needStr(R, `${PS}.books.proIdField`, W);
  const sf = needStr(R, `${PS}.start.field`, W);
  const ff = needStr(R, `${PS}.start.fallback.field`, W);
  const pick = needStr(R, `${PS}.start.fallback.pick`, W);
  const mon = needStr(R, `${PS}.start.fallback.month`, W);
  const sep = needStr(R, `${PS}.start.separator`, W);
  const pat = re(needStr(R, `${PS}.periodPattern`, W));
  if (pick !== MODE.min) throw new RuleConfigError(`${W}#formal.periodScope.start.fallback.pick 不支持 ${pick}`);
  return arr.map(b => {
    const key = str(need(b, kf, src));
    let start = null; let from = null;
    if (str(b[sf])) { start = str(b[sf]); from = sf; }
    else if (Array.isArray(b[ff]) && b[ff].length && b[ff].every(y => Number.isInteger(Number(y)))) {
      start = `${Math.min(...b[ff].map(Number))}${sep}${mon}`; from = `${ff}.${pick}${sep}${mon}`;
    }
    if (!start || !pat.test(start)) throw new RuleConfigError(`${src} 账簿 ${key} 无法解析起始期间（${sf} / ${ff}）`);
    return { key, label: str(b[lf]) || key, proId: norm(need(b, pf, src)), start, from };
  });
}

/** 票的期间：按 periodScope.invoicePeriod 顺序取（命中行 book_period → 开票日期所在月），截 periodLength 并须符合 periodPattern */
function invoicePeriod(inv, hit, R) {
  const len = needInt(R, `${PS}.periodLength`, W);
  const pat = re(needStr(R, `${PS}.periodPattern`, W));
  for (const s of needArr(R, `${PS}.invoicePeriod`, W)) {
    const side = needStr(s, 'side', `${W}#formal.periodScope.invoicePeriod`);
    const f = needStr(s, 'field', `${W}#formal.periodScope.invoicePeriod`);
    if (side !== MODE.candidate && side !== MODE.invoice) throw new RuleConfigError(`${W}#formal.periodScope.invoicePeriod 不支持 side=${side}`);
    const o = side === MODE.candidate ? hit : inv;
    if (!o) continue;
    const v = str(o[f]).slice(0, len);
    if (v && pat.test(v)) return { period: v, periodFrom: `${side}.${f}` };
  }
  return { period: null, periodFrom: null };
}

/**
 * 账簿起点范围判定：账簿按 periodScope.bookFrom 顺序确定（hit=命中行 pro_id；linked=发票 OA/凭证关联推出的唯一 proId），
 * 返回 { known, bookKey, bookLabel, start, startFrom, period, periodFrom, inScope }；账簿不可知 → known=false（不判范围）
 */
function scopeCheck(inv, hit, R, opt) {
  const starts = bookStarts(R, opt);
  const byPro = new Map(starts.map(x => [x.proId, x]));
  const pf = needStr(R, 'invoiceMatch.formal.proId.candidateField', W);
  const lf = needStr(R, 'invoiceMatch.formal.proId.linkedField', W);
  let book = null; let bookFrom = null;
  for (const how of needArr(R, `${PS}.bookFrom`, W)) {
    if (how === MODE.hit) { if (hit && byPro.has(norm(hit[pf]))) { book = byPro.get(norm(hit[pf])); bookFrom = how; } }
    else if (how === MODE.linked) {
      const ls = [...new Set((Array.isArray(inv && inv[lf]) ? inv[lf] : []).map(norm).filter(Boolean))];
      if (ls.length === 1 && byPro.has(ls[0])) { book = byPro.get(ls[0]); bookFrom = how; }
    } else throw new RuleConfigError(`${W}#formal.periodScope.bookFrom 不支持 ${how}`);
    if (book) break;
  }
  if (!book) return { known: false, inScope: null };
  const p = invoicePeriod(inv, bookFrom === MODE.hit ? hit : null, R);
  return { known: true, bookFrom, bookKey: book.key, bookLabel: book.label, start: book.start, startFrom: book.from, ...p,
    inScope: p.period == null ? null : p.period >= book.start };
}

/** 范围外·不处理：单独状态，不是阻断、不计入转人工、不进异常中心（标记全部取自配置） */
function outOfScope(base, sc, R, extra = {}) {
  const S = needObj(R, PS, W);
  return { ...base, ...extra, status: needStr(R, `${PS}.status`, W), reason: needStr(R, `${PS}.reason`, W), label: needStr(R, `${PS}.label`, W),
    blocking: need(S, 'blocking', W), countAsManual: need(S, 'countAsManual', W), exceptionCenter: need(S, 'exceptionCenter', W), scope: sc };
}

/**
 * F-374 二次修订（11-25 17:01）形式发票匹配：
 *   候选 = 票号对上 candidateNoFields 任一 且 金额整数分严格相等 且 候选自身 proId 在 books.json 白名单；
 *   同组多份抓取取最新（F-285 修订），去重后仍多候选 / 最新并列 → 转人工；
 *   发票有 OA/凭证关联推出的 proId（linkedField）时，任一与命中行 proId 不一致 → 转人工。
 */
/**
 * F-374 四次修订（2026-12-22，方案 B）：T0 一票多明细行子表逐行配对。
 *   子表行（OA 补助明细表）由 oa_form.json 落库到 v3_oa_document_subtable，这里只做纯函数校验：
 *   分类非空且不重复、补助金额按「元」严格转整数分且 > 0、行数 >= minLines。
 */
function multiLineCfg(R) {
  const ML = needObj(R, 'invoiceMatch.formal.multiLine', W);
  if (ML.enabled !== true) return null;
  const matchBy = needStr(R, 'invoiceMatch.formal.multiLine.matchBy', W);
  if (matchBy !== 'invoiceNo') throw new RuleConfigError(`${W}#formal.multiLine.matchBy 不支持 ${matchBy}`);
  const minLines = needInt(R, 'invoiceMatch.formal.multiLine.minLines', W);
  if (minLines < 2) throw new RuleConfigError(`${W}#formal.multiLine.minLines 必须 >= 2`);
  return {
    subTable: needStr(R, 'invoiceMatch.formal.multiLine.subTable', W),
    categoryField: needStr(R, 'invoiceMatch.formal.multiLine.categoryField', W),
    amountField: needStr(R, 'invoiceMatch.formal.multiLine.amountField', W),
    minLines,
  };
}

/** 子表名（用于匹配结果留痕） */
function subTableName(R) {
  const ML = needObj(R, 'invoiceMatch.formal.multiLine', W);
  return str(ML.subTable);
}

/** 元文本 → 整数分（严格：非负、最多两位小数；非法/空返回 null） */
function yuanToCents(v) {
  if (v == null) return null;
  const s = String(v).replace(/[,，\s￥¥元]/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const parts = s.split('.');
  return Number(parts[0]) * 100 + Number(((parts[1] || '') + '00').slice(0, 2));
}

/** 校验并归一化 OA 子表行；返回 { ok, rows:[{category,amountCents}], reason } */
function parseSubRows(rows, R) {
  const ML = multiLineCfg(R);
  if (!ML) return { ok: false, reason: 'disabled', rows: [] };
  if (!Array.isArray(rows) || !rows.length) return { ok: false, reason: 'no_subtable', rows: [] };
  if (rows.length < ML.minLines) return { ok: false, reason: 'subtable_too_small', rows: [] };
  const out = []; const cats = new Set();
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'subtable_row_invalid', rows: [] };
    const category = str(raw[ML.categoryField]).trim();
    if (!category) return { ok: false, reason: 'subtable_category_missing', rows: [] };
    if (cats.has(category)) return { ok: false, reason: 'subtable_category_duplicate', rows: [] };
    cats.add(category);
    const amountCents = yuanToCents(raw[ML.amountField]);
    if (amountCents == null || amountCents <= 0) return { ok: false, reason: 'subtable_amount_invalid', rows: [] };
    out.push({ category, amountCents });
  }
  return { ok: true, rows: out, reason: 'ok', amountField: ML.amountField, subTable: ML.subTable, categoryField: ML.categoryField };
}

/** 老表单兜底（2026-12-22 用户裁决）：CLFYBX 等老报销表单已不再使用、没有补助明细子表，
 *  票号前缀命中白名单且（要求时）关联了单据 → 按「单据 ↔ 易税明细行合计」直接配对，不逐行看分类。 */
function legacyFallbackCfg(R) {
  const ML = needObj(R, 'invoiceMatch.formal.multiLine', W);
  const LF = ML.legacyFallback;
  if (!LF || LF.enabled !== true) return null;
  const prefixes = needArr(R, 'invoiceMatch.formal.multiLine.legacyFallback.invoicePrefixes', W).map(str).filter(Boolean);
  if (!prefixes.length) throw new RuleConfigError(W + '#formal.multiLine.legacyFallback.invoicePrefixes 不能为空');
  return { prefixes, requireLinkedDoc: need(LF, 'requireLinkedDoc', W) === true };
}

/**
 * 多明细行匹配（方案 B + 老表单兜底）：同票号（inv_no 逐字相同，不拿 keep_no 混入同报账单下的其他票）的全部易税明细行
 *   必须同 proId 且在白名单、去重（fetchedAt 最新）后唯一；
 *   【标准】有 OA 补助明细表 → 逐行配对：行数一致、金额多重集完全相等（每行 > 0）、合计 = 票面金额；
 *   【老表单兜底】无子表 + 票号前缀在 legacyFallback.invoicePrefixes 内 + 关联单据（requireLinkedDoc）→ 只核行合计 = 票面金额。
 *   任一不满足返回 {ok:false, why}，由调用方按原口径转人工。
 */
function matchFormalMulti(inv, candidates, R, opt, k, wl) {
  const ML = multiLineCfg(R);
  if (!ML) return { ok: false, why: 'disabled' };
  const fail = (why, extra = {}) => ({ ok: false, why, ...extra });
  const noField = needStr(R, 'invoiceMatch.formal.invoiceNoField', W);
  const amtKey = needStr(R, 'invoiceMatch.formal.amountKey', W);
  const pf = needStr(R, 'invoiceMatch.formal.proId.candidateField', W);
  const lf = needStr(R, 'invoiceMatch.formal.proId.linkedField', W);
  const linked = [...new Set((Array.isArray(inv[lf]) ? inv[lf] : []).map(norm).filter(Boolean))];
  const sub = parseSubRows(opt && opt.subRows, R);
  let legacy = false;
  if (!sub.ok) {
    const FB = legacyFallbackCfg(R);
    const invNo = formalNo(k && k.vals ? k.vals[noField] : '', R);
    if (FB && invNo && FB.prefixes.some(p => invNo.startsWith(p)) && (!FB.requireLinkedDoc || linked.length > 0)) legacy = true;
    else return fail(sub.reason);
  }
  const sameNoAll = (candidates || []).filter(c => formalNo(c[noField], R) && formalNo(c[noField], R) === k.vals[noField]);
  if (!sameNoAll.length) return fail('no_lines');
  const outWl = sameNoAll.filter(c => !wl.has(norm(c[pf])));
  if (outWl.length) return fail('line_out_of_whitelist', { outOfWhitelist: outWl });
  const proIds = new Set(sameNoAll.map(c => norm(c[pf])));
  if (proIds.size !== 1) return fail('mixed_pro');
  const hp = [...proIds][0];
  const d = dedupeLatest(sameNoAll, R);
  let kept = d.kept;
  if (d.ties.length) {
    if (!legacy) return fail('dedupe_tie', { ties: d.ties });
    // 老表单兜底：同金额并列去重组内，若各行都有易税源 ID（ysId）且互不相同，说明是易税侧多条真实明细而非重复抓取 → 不判 tie
    const unresolved = [];
    for (const t of d.ties) {
      const srcs = t.rows.map(h => str(h.ysId));
      if (srcs.every(Boolean) && new Set(srcs).size === srcs.length) kept = kept.concat(t.rows);
      else unresolved.push(t);
    }
    if (unresolved.length) return fail('dedupe_tie', { ties: unresolved });
  }
  if (kept.length < ML.minLines) return fail('too_few_lines', { kept });
  let lineAmts;
  try { lineAmts = kept.map(c => cents(c[amtKey], amtKey)); } catch (e) { return fail('line_amount_invalid'); }
  if (lineAmts.some(x => !(x > 0))) return fail('line_amount_invalid');
  const sum = lineAmts.reduce((a, b) => a + b, 0);
  if (!legacy) {
    if (kept.length !== sub.rows.length) return fail('row_count_mismatch', { kept, rows: sub.rows });
    const sortedLine = [...lineAmts].sort((a, b) => a - b);
    const sortedOa = sub.rows.map(r => r.amountCents).sort((a, b) => a - b);
    if (!sortedLine.every((v, i) => v === sortedOa[i])) return fail('row_amount_mismatch', { kept, rows: sub.rows });
  }
  if (sum !== k.vals[amtKey]) return fail('sum_mismatch', { sum });
  const bps = [...new Set(kept.map(c => str(c.bookPeriod)).filter(Boolean))];
  if (bps.length > 1) return fail('mixed_period');
  // 逐行配对明细（审计/详情用）：有子表按金额贪心配对；老表单兜底无分类，按易税行自身列出
  let pairs;
  if (legacy) {
    pairs = kept.map(c => ({ category: null, amountCents: cents(c[amtKey], amtKey), lineId: c.id, ysId: c.ysId != null ? c.ysId : null, invoiceNo: c.invoiceNo || null, keepNo: c.keepNo || null }));
  } else {
    const pool = [...kept];
    pairs = sub.rows.map(r => {
      const i = pool.findIndex(c => cents(c[amtKey], amtKey) === r.amountCents);
      const line = i >= 0 ? pool.splice(i, 1)[0] : null;
      return { category: r.category, amountCents: r.amountCents, lineId: line ? line.id : null, ysId: line && line.ysId != null ? line.ysId : null, invoiceNo: line ? line.invoiceNo : null, keepNo: line ? line.keepNo : null };
    });
  }
  const common = { ok: true, proId: hp, hits: kept, hit: kept[0], pairs, subRows: legacy ? [] : sub.rows, rawCount: sameNoAll.length, stale: d.stale, linked, linkedChecked: linked.length > 0, count: kept.length, legacyFallback: legacy };
  if (linked.some(p => p !== hp)) return { ...common, conflict: true };
  const rep = bps.length === 1 ? { ...kept[0], bookPeriod: bps[0] } : { ...kept[0], bookPeriod: null };
  return { ...common, conflict: false, rep };
}

function matchFormal(inv, candidates, R, opt = {}) {
  const k = formalKeyOf(inv, R);
  const noField = needStr(R, 'invoiceMatch.formal.invoiceNoField', W);
  const amtKey = needStr(R, 'invoiceMatch.formal.amountKey', W);
  const candNo = needArr(R, 'invoiceMatch.formal.candidateNoFields', W);
  const tol = needInt(R, 'invoiceMatch.formal.amountToleranceCents', W);
  const P = needObj(R, 'invoiceMatch.formal.proId', W);
  const pf = needStr(R, 'invoiceMatch.formal.proId.candidateField', W);
  const lf = needStr(R, 'invoiceMatch.formal.proId.linkedField', W);
  const onBadNo = needStr(R, 'invoiceMatch.formal.invoiceNo.invalid', W);
  const onNone = needStr(R, 'invoiceMatch.formal.noCandidate', W);
  const onMulti = needStr(R, 'invoiceMatch.formal.multiMatch', W);
  const wl = proIdWhitelist(R, opt);
  const base = { rule: 'formal', missing: k.missing };
  if (!k.ok) return { ...base, status: k.reason === 'key_incomplete' ? onNone : onBadNo, reason: k.reason, hit: null, near: { otherAmount: [], outOfWhitelist: [] } };
  const sameNo = (candidates || []).filter(c => candNo.some(f => formalNo(c[f], R) && formalNo(c[f], R) === k.vals[noField]));
  const amtOk = c => { const v = c[amtKey] == null || str(c[amtKey]) === '' ? null : cents(c[amtKey], amtKey); return v != null && Math.abs(v - k.vals[amtKey]) <= tol; };
  const near = { otherAmount: sameNo.filter(c => !amtOk(c)), outOfWhitelist: sameNo.filter(c => amtOk(c) && !wl.has(norm(c[pf]))) };
  const raw = sameNo.filter(c => amtOk(c) && wl.has(norm(c[pf])));
  // 未唯一命中时：账簿可由关联推出且开票月早于起点 → 范围外（不计入转人工）
  const preScope = r => { const sc = scopeCheck(inv, null, R, opt); return sc.inScope === false ? outOfScope(base, sc, R, { ...r, manualReason: r.reason }) : { ...r, scope: sc }; };
  // 2026-12-22 F-374 四次修订（方案 B）：单行无命中时尝试「子表逐行配对」；失败仍按原口径（no_candidate 转人工），
  //   只在返回值附 multiLine.why 便于排查，不新增原因码（不改变三栏/月结清单口径与文案映射）。
  if (!raw.length) {
    const mm = matchFormalMulti(inv, candidates, R, opt, k, wl);
    if (mm && mm.ok) {
      const extra2 = { near, rawCount: mm.rawCount, stale: mm.stale };
      if (mm.conflict) return { ...base, ...extra2, status: needStr(R, 'invoiceMatch.formal.proId.linkedConflict', W), reason: 'pro_id_conflict', hit: null, candidate: mm.hit, hits: mm.hits, proId: mm.proId, linkedProIds: mm.linked, count: mm.count, proIdFrom: P.from, multi: true, multiRows: mm.pairs, linkedChecked: mm.linkedChecked };
      const okM = { ...base, ...extra2, hit: mm.hit, hits: mm.hits, count: mm.count, proId: mm.proId, proIdFrom: P.from, linkedChecked: mm.linkedChecked,
        multi: true, multiRows: mm.pairs, multiSubTable: mm.legacyFallback ? null : subTableName(R), multiRowsCount: mm.subRows.length, legacyFallback: !!mm.legacyFallback };
      const scM = scopeCheck(inv, mm.rep, R, opt);
      if (scM.known && scM.period == null) return { ...okM, status: needStr(R, `${PS}.missingPeriod`, W), reason: 'period_unknown', hit: null, candidate: mm.hit, scope: scM };
      if (scM.inScope === false) return outOfScope(base, scM, R, okM);
      return { ...okM, status: 'matched', reason: 'ok', scope: scM };
    }
    const failInfo = mm ? { multiLine: { why: mm.why } } : null;
    return preScope({ ...base, status: onNone, reason: 'no_candidate', hit: null, count: 0, near, ...(failInfo ? failInfo : {}) });
  }
  const d = dedupeLatest(raw, R);
  const extra = { near, rawCount: raw.length, stale: d.stale };
  if (d.ties.length) return preScope({ ...base, ...extra, status: needStr(R, 'invoiceMatch.formal.dedupe.tie', W), reason: 'dedupe_tie', hit: null, count: raw.length, hits: raw, ties: d.ties });
  if (d.kept.length > 1) return preScope({ ...base, ...extra, status: onMulti, reason: 'multi_match', hit: null, count: d.kept.length, hits: d.kept });
  const hit = d.kept[0];
  const hp = norm(hit[pf]);
  const linked = [...new Set((Array.isArray(inv[lf]) ? inv[lf] : []).map(norm).filter(Boolean))];
  if (linked.some(p => p !== hp)) return { ...base, ...extra, status: needStr(R, 'invoiceMatch.formal.proId.linkedConflict', W), reason: 'pro_id_conflict', hit: null, candidate: hit, proId: hp, linkedProIds: linked, count: 1, proIdFrom: P.from };
  const ok = { ...base, ...extra, hit, count: 1, proId: hp, proIdFrom: P.from, linkedChecked: linked.length > 0 };
  const sc = scopeCheck(inv, hit, R, opt);
  if (sc.known && sc.period == null) return { ...ok, status: needStr(R, `${PS}.missingPeriod`, W), reason: 'period_unknown', hit: null, candidate: hit, scope: sc };
  if (sc.inScope === false) return outOfScope(base, sc, R, ok);
  return { ...ok, status: 'matched', reason: 'ok', scope: sc };
}

/** 在候选里找同一张票：形式发票走 F-374；普通票三项唯一命中才算，缺销方税号阻断待补抓（F-375） */
function match(inv, candidates, R, opt = {}) {
  if (isFormal(inv, R)) return matchFormal(inv, candidates, R, opt);
  const S = needObj(R, 'invoiceMatch.sellerTaxMissing', W);
  const sk = needStr(R, 'invoiceMatch.sellerTaxMissing.key', W);
  const flag = needStr(R, 'invoiceMatch.sellerTaxMissing.flag', W);
  const cflag = needStr(R, 'invoiceMatch.sellerTaxMissing.candidateFlag', W);
  const block = needStr(R, 'invoiceMatch.sellerTaxMissing.behavior', W) === 'block';
  const k = keyOf(inv, R, opt);
  if (!k.ok) {
    const pending = block && k.reason === 'key_incomplete' && k.missing.includes(sk);
    // F-375 修订（12-03）：登记的票种（51/61/95）缺销方税号 → 按 票号+开票日期+金额 降级匹配，其余票种口径不变
    const dg = pending ? needObj(R, 'invoiceMatch.sellerTaxMissing.degrade', W) : null;
    const dgTypes = dg ? needArr(R, 'invoiceMatch.sellerTaxMissing.degrade.types', W).map(norm) : [];
    const typeCode = norm(inv && (inv.invoiceType != null ? inv.invoiceType : inv.typeCode));
    if (dg && dgTypes.includes(typeCode)) {
      const dk = degradeKeyOf(inv, R);
      if (dk.ok) {
        const onMulti = needStr(R, 'invoiceMatch.sellerTaxMissing.degrade.multiMatch', W);
        const hits2 = (candidates || [])
          .map(c => ({ c, ck: degradeKeyOf(c, R) }))
          .filter(x => x.ck.ok && x.ck.key === dk.key).map(x => x.c);
        if (hits2.length > 1) return { rule: 'ordinary', status: onMulti, reason: 'multi_match', hit: null, count: hits2.length, degraded: true, degradeType: typeCode };
        if (hits2.length === 1) return { rule: 'ordinary', status: 'matched', reason: needStr(R, 'invoiceMatch.sellerTaxMissing.degrade.reason', W), hit: hits2[0], count: 1, degraded: true, degradeType: typeCode };
        return { rule: 'ordinary', status: 'blocked', reason: flag, missing: [sk], hit: null, pendingRefetch: true, pendingSide: 'invoice', degraded: true, degradeType: typeCode,
          label: needStr(R, 'invoiceMatch.sellerTaxMissing.degrade.noCandidateReason', W) };
      }
    }
    return { rule: 'ordinary', status: 'blocked', reason: pending ? flag : k.reason, missing: k.missing, hit: null, pendingRefetch: pending, pendingSide: pending ? 'invoice' : null, label: pending ? S.label : null };
  }
  const ks = (candidates || []).map(c => ({ c, ck: keyOf(c, R, opt) }));
  const hits = ks.filter(x => x.ck.ok && x.ck.key === k.key).map(x => x.c);
  if (hits.length > 1) return { rule: 'ordinary', status: 'manual', reason: 'multi_match', hit: null, count: hits.length };
  if (hits.length === 1) return { rule: 'ordinary', status: 'matched', reason: 'ok', hit: hits[0] };
  // 无命中：同号同日期的候选缺销方税号 → 不降级，阻断待补抓
  const keys = needArr(R, 'invoiceMatch.keys', W).filter(x => x !== sk);
  const pend = block ? ks.filter(x => !x.ck.ok && x.ck.reason === 'key_incomplete' && x.ck.missing.includes(sk)
    && keys.every(f => x.ck.vals[f] && x.ck.vals[f] === k.vals[f])).map(x => x.c) : [];
  if (pend.length) return { rule: 'ordinary', status: 'blocked', reason: cflag, missing: [sk], hit: null, pendingRefetch: true, pendingSide: 'candidate', label: S.label, candidates: pend };
  return { rule: 'ordinary', status: 'none', reason: 'no_candidate', hit: null };
}

/** F-333 购买方校验 */
function buyerCheck(inv, R) {
  const allowNames = needArr(R, 'invoiceBuyer.allowKeywords', 'invoice-buyer.json').map(str);
  const allowTax = needArr(R, 'invoiceBuyer.allowTaxNos', 'invoice-buyer.json').map(norm);
  const B = needObj(R, 'invoiceMatch.buyer', W);
  const name = str(inv.buyerName);
  const tax = norm(inv.buyerTaxNo);
  if (tax) return allowTax.includes(tax) ? { ok: true, by: 'tax_no' } : { ok: false, code: 'buyer_rejected', by: 'tax_no', reason: `购买方税号 ${tax} 不在白名单` };
  if (name) return allowNames.includes(name) ? { ok: true, by: 'name' } : { ok: false, code: 'buyer_rejected', by: 'name', reason: `购买方「${name}」不是白名单主体` };
  return B.missingBehavior === 'block' ? { ok: false, code: 'buyer_missing', by: null, reason: '购买方名称与税号都为空（D5：缺源数据阻断）' } : { ok: true, by: null };
}

module.exports = { VERSION, isFormal, keyOf, formalKeyOf, degradeKeyOf, proIdWhitelist, dedupeLatest, bookStarts, invoicePeriod, scopeCheck, matchFormal, matchFormalMulti, parseSubRows, match, buyerCheck };
