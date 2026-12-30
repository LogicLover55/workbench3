'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 形式发票（易税票种 T0）全流程（2026-11-06 用户第 7 条 + 第 2 轮）
 *
 * 用户口径：
 *   形式发票不能走易税 OCR（识别不了非正常发票），要手工录入：发票种类=形式发票、
 *   开票日期、发票代码、发票号码（按记账日期生成，重复往后加 001）、合计金额、上传图片。
 *   录入保存后，后续「采集 / 提交 / 验收」与正常发票完全一样。
 *
 * 这里做三件事：
 *   1) 按金额生成一张只带金额的图片（tools/form_invoice_image.js）
 *   2) 把票面录进易税（tools/yishui_manual_form.mjs，内部走易税「手工录入 + 保存」那条接口）
 *   3) 回本地登记 T0 票、留档图片、挂到单据上，并把票采集到易税项目
 *
 * 号码规则（用户原话：根据记账日期生成，重复的话在后边按顺序加 001）：
 *   发票代码 = 记账日期 YYYYMMDD
 *   发票号码 = YYYYMMDD（当天第一张）→ YYYYMMDD001 → YYYYMMDD002 …
 *   「记账日期」默认取今天（工作台默认制单日期也是今天，2026-11-06 第 2 条）。
 *
 * ⚠️ 2026-11-10 用户第 6 条（收工程款 07-12，ID0069）：
 *   金额**不能取单据金额**。收工程款单据是"结算口径"（已扣一道管理费），凭证里真正
 *   无票入账的是成本费用类借方分录（5501070901 结算额 1.5% + 4.5% 共 71,426.60）。
 *   取单据金额会生成 1,172,586.79 的票，与凭证对不上，用户事后只能去删。
 *   正确做法见 plan()：按凭证「成本费用类借方分录」逐科目逐金额推导 → 用户确认 → 逐张生成。
 */
const fs = require('../support/fs');
const path = require('path');
const { execFileSync } = require('../support/deny').child_process;
const { get, all, run } = require('../support/db');
const invRepo = require('../repositories/invoiceRepo');
const audit = require('../repositories/auditRepo');
const subjectRole = require('../support/rules').subjectRole;
const yishuiAction = require('./yishuiActionService');
const poolUpload = require('./poolUploadService');
const linkSync = require('./linkSyncService');
const cfgMod = require('../support/config');
const { now } = require('../support/date');
const { todayLocal } = require('../support/libDate');

const { APP_ROOT, SNAPSHOT, V21_TOOLS } = require('../support/paths');
const IMG_TOOL = path.join(V21_TOOLS, 'form_invoice_image.js');
const YS_TOOL = path.join(V21_TOOLS, 'yishui_manual_form.mjs');
const IMG_DIR = path.join(SNAPSHOT, 'raw', 'formimg');

/** form-v3：2026-11-12 起支持借方红字行单独开负数（红字）形式发票 */
const VERSION = 'form-v4';
/** 一张单据最多自动拆几张形式发票（超过就按科目合并、再超过就合并成一张） */
const MAX_ITEMS = 8;

function err(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

/** 本地时区的今天：统一走 lib/date（原实现见 2026-11-12 用户第 1 条「日期口径只定义一处」） */

function yuan(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

/**
 * 票号：代码 = 记账日期，号码 = 记账日期 + 递增序号
 * 先看本地已登记的 T0 票，再让易税那边回查兜底（工具本身按票号幂等）。
 */
function nextNo(date, code) {
  const base = String(code);
  const used = new Set(all(
    `SELECT invoice_no FROM invoice WHERE invoice_type='T0' AND IFNULL(invoice_code,'')=?`, [base],
  ).map(r => String(r.invoice_no)));
  if (!used.has(base)) return base;
  for (let i = 1; i < 1000; i++) {
    const no = base + String(i).padStart(3, '0');
    if (!used.has(no)) return no;
  }
  throw err('PARAM_INVALID', `发票号码用尽：${base} 当天已超过 999 张形式发票`);
}

function runJson(cmd, args, timeout = 240000) {
  const stdout = execFileSync(process.execPath, [cmd, ...args], {
    timeout, encoding: 'utf8', cwd: APP_ROOT, maxBuffer: 8 * 1024 * 1024,
  });
  const line = String(stdout).trim().split('\n').filter(Boolean).pop();
  try {
    return JSON.parse(line);
  } catch (e) {
    throw err('YISHUI_MANUAL_FAILED', '脚本没有返回可解析的结果：' + String(stdout).slice(-300));
  }
}

/** 按权重把 total 分摊到各行（最大余额法），返回等长数组、和恰好等于 total */
function allocateByWeight(total, weights) {
  const t = Math.max(0, Number(total || 0));
  const ws = weights.map(w => Math.max(0, Number(w || 0)));
  const sum = ws.reduce((a, b) => a + b, 0);
  if (!sum || t <= 0) return ws.map(() => 0);
  const exact = ws.map(w => t * w / sum);
  const out = exact.map(v => Math.floor(v));
  let rest = t - out.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, rem: v - Math.floor(v) })).sort((a, b) => b.rem - a.rem);
  for (let k = 0; k < order.length && rest > 0; k++, rest--) out[order[k].i] += 1;
  return out;
}

function subjectShort(line) {
  const seg = String(line.subject_path || '').split(/[\\/]/).filter(Boolean);
  return String(line.subject_name || '').trim() || seg.slice(-1)[0] || '';
}

/** 把若干明细行合并成一张票：金额相加、摘要相同就留、不同就取第一条并标张数 */
function mergeRows(rows, keyOf) {
  const map = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return [...map.values()].map(list => {
    const cents = list.reduce((s, r) => s + r.cents, 0);
    const first = list[0].line;
    const summaries = [...new Set(list.map(r => String(r.line.summary || '').trim()).filter(Boolean))];
    return {
      amountCents: cents,
      lineCount: list.length,
      subjectCode: first.subject_code || null,
      subjectPath: first.subject_path || null,
      subjectName: subjectShort(first),
      summary: summaries.length === 1 ? summaries[0] : (summaries[0] || '') + (summaries.length > 1 ? `（等 ${summaries.length} 种摘要）` : ''),
      lines: list.map(r => ({
        voucherNo: `${r.line.fiscal_year}年${r.line.period}期第${r.line.voucher_no}号`,
        lineNo: r.line.line_no, cents: r.cents,
        subjectCode: r.line.subject_code, summary: r.line.summary,
      })),
    };
  }).sort((a, b) => b.amountCents - a.amountCents);
}

/**
 * 从一批凭证推导「成本费用合计 / 已挂票 / 缺口」——plan 与 planByVoucher 共用
 *
 * 2026-11-12 用户第 32 条：借方**红字**成本费用行不能丢。工资凭证里「代扣食堂生活费冲成本」
 * 记的是「借 5501070701 食堂费用 −100」，原来 SQL 卡 `debit_cents > 0`，负数行既不显示也不开票，
 * 用户以为漏了。现在负数行照常进 costLines（costTotal 按代数和，负数自然抵减），
 * 需要时可以为它单独开一张负数形式发票（红字）。
 * @param {Array<{id:number}>} vs ncc_voucher 行
 */
function deriveGap(vs) {
  const ph = vs.map(() => '?').join(',');
  const vids = vs.map(v => v.id);
  const lines = all(`SELECT l.line_no, l.subject_code, l.subject_name, l.subject_path, l.summary, l.debit_cents,
      v.fiscal_year, v.period, v.voucher_no
    FROM ncc_voucher_line l JOIN ncc_voucher v ON v.id=l.voucher_id
    WHERE l.voucher_id IN (${ph}) AND l.debit_cents <> 0
    ORDER BY v.fiscal_year, v.period, CAST(v.voucher_no AS INTEGER), l.line_no`, vids);

  const costLines = lines.filter(l => subjectRole.roleOf(l) === 'cost');
  const costTotal = costLines.reduce((s, l) => s + Number(l.debit_cents || 0), 0);
  // 已挂票拆成正/负两桶：正数票只能盖正数行，红字票只冲红字行（2026-11-12 用户第 33 条）
  const inv = get(`SELECT IFNULL(SUM(CASE WHEN i.total_cents > 0 THEN i.total_cents ELSE 0 END),0) pos,
      IFNULL(SUM(CASE WHEN i.total_cents < 0 THEN i.total_cents ELSE 0 END),0) neg
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.voucher_id IN (${ph})`, vids);
  const linkedPos = Number(inv.pos || 0);
  const linkedNeg = Number(inv.neg || 0);   // <= 0
  const linked = linkedPos + linkedNeg;

  return { vids, lines, costLines, costTotal, linked, linkedPos, linkedNeg, gap: Math.max(0, costTotal - linked) };
}

/**
 * 形式发票「该开多少」预演（2026-11-10 用户第 6 条）
 *
 * 推导链：
 *   单据 →(oa_voucher_relation) 所挂凭证 → 借方「成本费用」分录（rules/subjectRole）
 *   → 合计成本费用 C；已挂票（含 T0，防止重复补）L；缺口 G = C − L
 *   → 把 L 按各行金额比例摊回去，得到每行"还没票的那部分"
 *   → 同科目同摘要合并成一张（>8 张按科目合并，再>8 张合并成一张）
 *
 * 为什么先摊已挂票再合并：合并凭证里常有多张单据共用一张凭证，票已经挂在凭证上，
 * 直接按行全额生成会重复补票。
 */
function plan(oaId) {
  const id = Number(oaId);
  const doc = get('SELECT * FROM oa_document WHERE id=?', [id]);
  if (!doc) throw err('NOT_FOUND', `单据不存在：${id}`);

  // vanished（NCC 已删）的凭证不能作为开票依据 —— 软标记只留痕迹。
  const vs = all(`SELECT v.id, v.fiscal_year, v.period, v.voucher_no, v.voucher_date, v.summary, v.debit_cents
    FROM oa_voucher_relation r JOIN ncc_voucher v ON v.id=r.voucher_id
    WHERE r.oa_id=? AND v.vanished_at IS NULL
    ORDER BY v.fiscal_year, v.period, CAST(v.voucher_no AS INTEGER)`, [id]);

  const out = {
    oaId: id, docNo: doc.doc_no, title: doc.title, date: todayLocal(),
    docAmountCents: doc.amount_cents == null ? null : Number(doc.amount_cents),
    vouchers: vs.map(v => ({
      id: v.id, label: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
      summary: v.summary, debitCents: v.debit_cents,
    })),
    basis: 'voucher', costTotalCents: 0, linkedCents: 0, gapCents: 0,
    items: [], totalCents: 0, hint: null, warnings: [],
    formAllowed: true, formBlockedReason: null,
  };

  // 没挂凭证：推不出科目，只能按单据金额兜底（并明确告诉用户这是兜底，不是推导）
  if (!vs.length) {
    const fallback = Number(doc.amount_cents || 0);
    out.basis = 'doc';
    out.items = fallback > 0 ? [{
      amountCents: fallback, lineCount: 0, subjectCode: null, subjectPath: null, subjectName: null,
      summary: doc.title, lines: [],
    }] : [];
    out.totalCents = fallback;
    out.hint = '这张单据还没挂凭证，推不出成本费用科目，只能按单据金额 ' + yuan(fallback) +
      ' 元生成；建议先把单据挂到凭证上再来。';
    out.warnings.push('按单据金额兜底');
    return out;
  }

  const { costLines, costTotal, linked, linkedPos, linkedNeg } = deriveGap(vs);

  out.costTotalCents = costTotal;
  out.linkedCents = linked;
  out.gapCents = Math.max(0, costTotal - linked);

  if (!costLines.length) {
    out.basis = 'doc';
    const fallback = Number(doc.amount_cents || 0);
    out.items = fallback > 0 ? [{
      amountCents: fallback, lineCount: 0, subjectCode: null, subjectPath: null, subjectName: null,
      summary: doc.title, lines: [],
    }] : [];
    out.totalCents = fallback;
    out.hint = '所挂凭证的借方没有成本费用科目（纯收付款/往来），按科目推不出该补多少票，只能按单据金额兜底。';
    out.warnings.push('凭证借方无成本费用科目');
    return out;
  }

  // 已挂票按行金额比例摊回去，剩下的才是每行真正缺票的金额
  // （净缺口 <= 0 也要算：红字行可能还单独欠一张，见 gapItems 注释）
  const groups = gapItems(costLines, linkedPos, linkedNeg, costTotal);

  out.items = groups;
  out.totalCents = groups.reduce((s, g) => s + g.amountCents, 0);
  const reds = groups.filter(g => g.amountCents < 0);

  if (!groups.length) {
    out.hint = `所挂凭证成本费用合计 ${yuan(costTotal)} 元，已挂发票 ${yuan(linked)} 元，已经够了，不需要再补形式发票。`;
    return out;
  }

  out.hint = `按所挂凭证的成本费用科目推导：成本费用合计 ${yuan(costTotal)} 元`
    + (linked > 0 ? `，已挂发票 ${yuan(linked)} 元，缺口 ${yuan(out.gapCents)} 元` : '，还没有挂过票')
    + `，建议生成 ${groups.length} 张形式发票、合计 ${yuan(out.totalCents)} 元。`
    + (reds.length ? `其中 ${reds.length} 张是借方红字（合计 ${yuan(reds.reduce((s, g) => s + g.amountCents, 0))} 元），红字票要单独开。` : '')
    + (out.docAmountCents != null && out.totalCents !== out.docAmountCents
      ? `（单据金额 ${yuan(out.docAmountCents)} 元是结算口径，不等于该补票金额，别用单据金额）` : '');
  return out;
}

/** 缺口 → 待开票行（先按已挂票比例摊，再按科目/摘要合并到不超过 MAX_ITEMS 张）
 *  2026-11-12 用户第 33 条：借方红字行**正负分开摊**。
 *  原来的算法把已挂票摊到「全部行（含负数）」上，红字行会被摊到负数份额、缺口变 0 ——
 *  一旦正数行已经被一张票盖住（如办公费 600 已开票），食堂 −300 就永远出不来。
 *  现在：正数票只在正数行之间摊，红字票只冲红字行；红字行的缺口 = 自己负值 − 已开的红字票。
 *  这样红字行既不会被正数票"吃掉"，也不会每次都重复开一张。
 *  @param {number} linkedPos 已挂正数票合计
 *  @param {number} linkedNeg 已挂红字票合计（<= 0）
 */
function gapItems(costLines, linkedPos, linkedNeg, costTotal) {
  const posIdx = [], negIdx = [];
  costLines.forEach((l, i) => {
    const c = Number(l.debit_cents || 0);
    if (c > 0) posIdx.push(i); else if (c < 0) negIdx.push(i);
  });
  const posTotal = posIdx.reduce((s, i) => s + Number(costLines[i].debit_cents || 0), 0);
  const negTotal = negIdx.reduce((s, i) => s - Number(costLines[i].debit_cents || 0), 0);
  const posShare = allocateByWeight(Math.min(Math.max(0, linkedPos), posTotal),
    posIdx.map(i => Number(costLines[i].debit_cents || 0)));
  const negShare = allocateByWeight(Math.min(Math.abs(Math.min(0, linkedNeg)), negTotal),
    negIdx.map(i => -Number(costLines[i].debit_cents || 0)));
  const shareOf = new Map();
  posIdx.forEach((i, k) => shareOf.set(i, posShare[k]));
  negIdx.forEach((i, k) => shareOf.set(i, -negShare[k]));
  const open = costLines
    .map((l, i) => ({ line: l, cents: Number(l.debit_cents || 0) - (shareOf.get(i) || 0) }))
    .filter(x => x.cents !== 0);

  let groups = mergeRows(open, r => `${r.line.subject_code}|${String(r.line.summary || '').trim()}`);
  if (groups.length > MAX_ITEMS) groups = mergeRows(open, r => String(r.line.subject_code));
  if (groups.length > MAX_ITEMS) groups = mergeRows(open, () => 'all');
  return groups;
}

/**
 * 无 OA 单据的凭证 → 形式发票预演（v2.1.41，用户第 23 条）
 *
 * 场景：竹溪 09 期 7 号「3 季度借款计息」这类凭证已声明「本凭证无流程」，没有 OA 单据，
 * 但借方是成本费用（财务费用/管理费用），按科目就该有票 —— 不能因为"没有单据"把补票堵死。
 *
 * 与单据版的差异：
 *   - 只取**本凭证**的借方成本费用分录（不去关联单据，因为压根没有单据）；
 *   - 借方没有成本费用科目时 formAllowed=false（纯收付款/往来凭证不该有票，不给形式发票入口）；
 *   - 不按单据金额兜底（无单据就没有"单据金额"这回事）。
 */
function planByVoucher(voucherId) {
  const id = Number(voucherId);
  const v = get('SELECT * FROM ncc_voucher WHERE id=?', [id]);
  if (!v) throw err('NOT_FOUND', `凭证不存在：${id}`);

  const hasDoc = all('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?', [id]).length;
  if (hasDoc) throw err('PARAM_INVALID', '本凭证已挂 OA 单据，请到单据上上传发票（发票要跟着单据走）');
  if (Number(v.oa_exempt || 0) !== 1) {
    throw err('PARAM_INVALID', '本凭证没有 OA 单据、也未声明「无流程」；请先点「本凭证无流程」声明后再上传发票');
  }

  const p = String(v.period || '').padStart(2, '0');
  const out = {
    voucherId: id, oaId: null, book: v.book,
    docNo: '凭证 ' + p + ' 期 ' + (v.voucher_no || '--') + ' 号',
    title: v.summary, date: todayLocal(),
    docAmountCents: v.debit_cents == null ? null : Number(v.debit_cents),
    vouchers: [{
      id: v.id, label: `${v.fiscal_year || ''}年${p}期第${v.voucher_no}号`,
      summary: v.summary, debitCents: v.debit_cents,
    }],
    basis: 'voucher', costTotalCents: 0, linkedCents: 0, gapCents: 0,
    items: [], totalCents: 0, hint: null, warnings: [],
    formAllowed: true, formBlockedReason: null,
  };

  const { costLines, costTotal, linked, linkedPos, linkedNeg } = deriveGap([v]);
  out.costTotalCents = costTotal;
  out.linkedCents = linked;
  out.gapCents = Math.max(0, costTotal - linked);

  if (!costLines.length) {
    out.formAllowed = false;
    out.formBlockedReason = '本凭证借方没有成本费用科目（纯收付款/往来），按科目不该有发票，不能录形式发票。';
    out.hint = out.formBlockedReason;
    out.warnings.push('凭证借方无成本费用科目');
    return out;
  }

  const groups = gapItems(costLines, linkedPos, linkedNeg, costTotal);
  out.items = groups;
  out.totalCents = groups.reduce((s, g) => s + g.amountCents, 0);
  const reds = groups.filter(g => g.amountCents < 0);

  if (!groups.length) {
    out.hint = `本凭证成本费用合计 ${yuan(costTotal)} 元，已挂发票 ${yuan(linked)} 元，已经够了，不需要再补形式发票。`;
    return out;
  }

  out.hint = `按本凭证的成本费用科目推导：成本费用合计 ${yuan(costTotal)} 元`
    + (linked > 0 ? `，已挂发票 ${yuan(linked)} 元，缺口 ${yuan(out.gapCents)} 元` : '，还没有挂过票')
    + `，建议生成 ${groups.length} 张形式发票、合计 ${yuan(out.totalCents)} 元。`
    + (reds.length ? `其中 ${reds.length} 张是借方红字（合计 ${yuan(reds.reduce((s, g) => s + g.amountCents, 0))} 元），红字票要单独开。` : '');
  return out;
}

/** 入参归一：支持 items 数组（新）与 amountCents/amountYuan（旧），全部分转成整数分。
 *  2026-11-12 用户第 32 条：允许**负数额**（红字形式发票），只拒绝 0。 */
function normalizeItems(opt) {
  const raw = Array.isArray(opt.items) && opt.items.length
    ? opt.items
    : (opt.amountCents != null && opt.amountCents !== '' ? [{ amountCents: opt.amountCents }] : []);
  return raw.map(it => {
    const cents = it.amountCents != null && it.amountCents !== ''
      ? Math.round(Number(it.amountCents))
      : Math.round(Number(it.amountYuan) * 100);
    if (!Number.isFinite(cents) || cents === 0) {
      throw err('PARAM_INVALID', '形式发票金额不能为 0（补票据以入账的那部分金额填；借方红字可填负数）');
    }
    return {
      amountCents: cents,
      subjectCode: it.subjectCode || null,
      subjectPath: it.subjectPath || null,
      subjectName: it.subjectName || null,
      summary: it.summary ? String(it.summary).slice(0, 200) : null,
    };
  });
}

/**
 * 建一张：金额图 → 易税手工录入 → 本地登记 + 留档 + 挂单据/挂凭证
 * @param {{oaId?:number|null, voucherId?:number|null}} ref 有单据挂单据，无单据（已声明无流程）挂凭证
 */
function createOne(ref, item, date, code) {
  const oaId = ref && ref.oaId ? Number(ref.oaId) : null;
  const voucherId = ref && ref.voucherId ? Number(ref.voucherId) : null;
  const no = nextNo(date, code);
  const amountText = yuan(item.amountCents);

  fs.mkdirSync(IMG_DIR, { recursive: true });
  const imgPath = path.join(IMG_DIR, `form_${no}.png`);
  const img = runJson(IMG_TOOL, [`--amount=${amountText}`, `--out=${imgPath}`], 120000);
  if (!img || img.ok !== true) {
    throw err('IMAGE_FAILED', `生成金额图片失败（${amountText} 元）：` + ((img && img.error) || '未知原因'));
  }

  const ys = runJson(YS_TOOL, [
    `--amount=${amountText}`, `--date=${date}`, `--code=${code}`, `--no=${no}`, `--image=${imgPath}`,
  ]);
  if (!ys || ys.ok !== true) {
    throw err('YISHUI_MANUAL_FAILED', `易税录入没成功（${amountText} 元）：` + ((ys && ys.error) || '未知原因'));
  }

  const inv = invRepo.upsertFromOcr({
    invNo: no, invCode: code, invType: 'T0', date,
    total: Number(amountText), tax: 0,
    sourceType: 'manual',
  });
  // upsertFromOcr 命中已有票不更新票面，金额/日期这里显式补一次（形式发票金额就是推导出来的那个数）
  // yishuiId 必须落库：它决定后续「易税里到底有没有这张票」的判断，缺了会被派生成假异常
  invRepo.updateFace(inv.id, { totalCents: item.amountCents, date, invCode: code, yishuiId: ys.invoiceId || null });
  invRepo.linkFile(inv.id, {
    filePath: path.relative(APP_ROOT, imgPath), mime: 'image/png', source: 'form_invoice',
  });
  if (oaId) {
    invRepo.linkOaInvoice(oaId, inv.id, {
      source: 'manual_form', confidence: 100, matchedBy: 'form_invoice', ruleVersion: VERSION,
    });
  }
  if (voucherId) {
    // 无单据凭证：只建「发票 ↔ 凭证」关系（与 PDF 上传同一口径，relation_source='manual'，
    // 重算/同步不会回收），**不伪造单据关系**
    const ts = now();
    run(`INSERT INTO invoice_voucher_relation
        (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,writeback_status,created_at,updated_at)
      VALUES (?,?,'manual',100,'form_invoice','form-invoice-v1',1,'pending',?,?)
      ON CONFLICT(invoice_id,voucher_id) DO NOTHING`, [inv.id, voucherId, ts, ts]);
  }
  // 票面只有金额，科目/摘要留一张旁挂 json，事后能对上凭证的哪一行（2026-11-10 用户第 6 条）
  try {
    fs.writeFileSync(path.join(IMG_DIR, `form_${no}.json`), JSON.stringify({
      invNo: no, amountCents: item.amountCents, date, oaId, voucherId,
      subjectCode: item.subjectCode, subjectPath: item.subjectPath,
      subjectName: item.subjectName, summary: item.summary, version: VERSION,
    }, null, 1), 'utf8');
  } catch (e) { /* 留档失败不影响建票 */ }

  return {
    id: inv.id, invNo: no, invoiceCode: code, invoiceType: 'T0',
    amountCents: item.amountCents, created: inv.created,
    subjectCode: item.subjectCode, subjectName: item.subjectName, summary: item.summary,
    yishuiId: ys.invoiceId || null, operateStatus: ys.operateStatus || null,
    reused: !!(ys.steps && ys.steps.existed),
    image: path.relative(APP_ROOT, imgPath),
  };
}

/** 逐张建票；中途失败把已建好的带回去（易税侧删不了票，重试前必须让人先核对） */
function makeAll(ref, items, date, code) {
  const made = [];
  for (const it of items) {
    try {
      made.push(createOne(ref, it, date, code));
    } catch (e) {
      // 中途失败：已经建好的票不退（易税侧删不了），把已完成的部分带回去让用户接着处理。
      // 消息里必须写清"哪几张已经建了"，否则用户重试会重复建票、易税里留一堆孤儿。
      const done = made.length
        ? `；已建好 ${made.length} 张：${made.map(m => m.invNo + '（' + yuan(m.amountCents) + '元）').join('、')}，重试前先核对，别重复建`
        : '';
      e.message = `第 ${made.length + 1}/${items.length} 张（${yuan(it.amountCents)} 元）失败：${e.message}${done}`;
      e.made = made;
      e.code = e.code || 'FORM_INVOICE_PARTIAL';
      throw e;
    }
  }
  return made;
}

/** 发票日期/票号代码归一 */
function dateCode(opt) {
  const date = String(opt.date || todayLocal()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err('PARAM_INVALID', `开票日期格式不对：${date}（要 2026-11-06 这种）`);
  return { date, code: date.replace(/-/g, '') };
}

/**
 * 录形式发票（可一次多张，2026-11-10 用户第 6 条）
 * @param {object} opt { oaId, items:[{amountCents,subjectCode,subjectName,summary}], amountCents?, date?, apply, operator, autoCollect? }
 */
async function create(opt) {
  const oaId = Number(opt.oaId);
  const doc = get('SELECT * FROM oa_document WHERE id=?', [oaId]);
  if (!doc) throw err('NOT_FOUND', `单据不存在：${oaId}`);
  if (doc.business_scope !== 'in_scope') throw err('PARAM_INVALID', '范围外单据不能录形式发票');

  const items = normalizeItems(opt);
  if (!items.length) throw err('PARAM_INVALID', '没有要生成的形式发票（金额必须大于 0）');

  const { date, code } = dateCode(opt);
  const totalCents = items.reduce((s, i) => s + i.amountCents, 0);

  if (opt.apply !== true) {
    return {
      apply: false, oaId, docNo: doc.doc_no, formType: 'form', date, invoiceCode: code,
      items: items.map(it => Object.assign({}, it, { amountText: yuan(it.amountCents) })),
      totalCents,
      message: `预演：将生成 ${items.length} 张形式发票，合计 ${yuan(totalCents)} 元；`
        + `票号按 ${date} 顺延（${code} → ${code}001 → …）`,
    };
  }

  const made = makeAll({ oaId }, items, date, code);

  // 凭证挂票关系必须一起补：只挂单据不挂凭证，凭证详情的「关联发票」还是空的、
  // 环节链还停在「待上传发票」（2026-11-06 用户第 3 条实测踩到）
  const vlink = linkSync.syncByOa(oaId, { apply: true });

  audit.logOperation({
    operationType: 'form_invoice_create', objectType: 'oa', objectId: String(oaId),
    before: null,
    after: {
      count: made.length, totalCents,
      invoices: made.map(m => ({
        invoiceId: m.id, invNo: m.invNo, invoiceCode: m.invoiceCode,
        amountCents: m.amountCents, subjectCode: m.subjectCode, summary: m.summary,
        ysInvoiceId: m.yishuiId,
      })),
    },
    operator: opt.operator || 'web',
  });

  // 采集到项目 + 算抵扣额（2026-11-06 用户口径：录完自动往下走，与附件票链路一致）
  //    action:'auto' = 采集 + 抵扣额一起做。形式发票税额恒 0 也必须让易税算一次
  //    （易税没算过就不让提交易税，会报「缺少抵扣额」——用户 11-06 实测踩到）。
  //    失败不影响已建好的票：票停在「已保存未采集」，用户在单据抽屉里还能再点采集。
  let collect = null;
  if (opt.autoCollect !== false) {
    try {
      // 这几张票刚在易税建好、还没进项目；待采集池索引是 30 分钟进程缓存，
      // 不失效的话紧接着的采集会拿旧缓存判「池里也没有」而整步跳过（2026-11-10 实测踩到）
      poolUpload.invalidatePoolIndex();
      const act = await yishuiAction.docAction({ oaId, action: 'auto', apply: true });
      const items2 = (act.items || []).map(x => ({ invNo: x.invNo, result: x.result, message: x.message }));
      const nos = new Set(made.map(m => m.invNo));
      const mine = items2.filter(x => nos.has(x.invNo));
      // need_upload 原来不计 failed，导致「采集整步被跳过」仍然报 collect.ok=true（用户看不出问题）
      collect = {
        ok: (act.summary.failed || 0) === 0 && (act.summary.needUpload || 0) === 0
          && mine.every(x => x.result !== 'need_upload' && x.result !== 'failed'),
        summary: act.summary, items: items2,
      };
    } catch (e) {
      collect = { ok: false, error: e.message };
    }
  }

  return {
    ok: true, apply: true, oaId, docNo: doc.doc_no, formType: 'form',
    count: made.length, totalCents,
    invoices: made,
    // 旧前端只认 invoice/yishui 两个单数字段，保留第一张做兼容
    invoice: made[0],
    yishui: { invoiceId: made[0].yishuiId, operateStatus: made[0].operateStatus, reused: made[0].reused },
    collect,
    vouchers: { count: vlink.vouchers.length, added: vlink.added },
    note: collect && collect.ok
      ? `已生成 ${made.length} 张形式发票、合计 ${yuan(totalCents)} 元，采集到项目并算好抵扣额（0），下一步提交/验收与正常发票一致`
      : `已生成 ${made.length} 张形式发票（易税已保存），采集到项目没成功，可在单据抽屉里再点「采集」重试`,
  };
}

/**
 * 无 OA 单据的凭证 → 录形式发票（v2.1.41，用户第 23 条）
 *
 * 用户口径：「没有挂单据、已经声明无单据的，属于成本费用科目的，也可以上传形式发票」。
 * 旧实现（v2.1.40）把形式发票挡在凭证通道外，理由是"金额要按单据推导"——
 * 但无单据凭证根本没有单据可推，借方成本费用分录本身就是推导依据（见 planByVoucher）。
 *
 * 与 create() 的差异只有三处：
 *   1) 主体是凭证（不校验 oa_document），要求无单据 + 已声明无流程 + 借方有成本费用科目；
 *   2) 建票只挂凭证（invoice_voucher_relation，manual），不伪造单据关系；
 *   3) 采集按凭证取票（yishuiAction.docAction 的 voucherId 模式）。
 */
async function createForVoucher(opt) {
  const vid = Number(opt.voucherId);
  if (!Number.isInteger(vid) || vid <= 0) throw err('PARAM_INVALID', 'voucherId 非法');
  const v = get('SELECT * FROM ncc_voucher WHERE id=?', [vid]);
  if (!v) throw err('NOT_FOUND', `凭证不存在：${vid}`);
  if (!cfgMod.booksInScope().includes(v.book)) {
    throw err('PARAM_INVALID', `凭证所属账簿「${v.book}」不在本期范围内`);
  }
  if (all('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?', [vid]).length) {
    throw err('PARAM_INVALID', '本凭证已挂 OA 单据，请到单据上上传发票（发票要跟着单据走）');
  }
  if (Number(v.oa_exempt || 0) !== 1) {
    throw err('PARAM_INVALID', '本凭证没有 OA 单据、也未声明「无流程」；请先点「本凭证无流程」声明后再上传发票');
  }
  // 借方没有成本费用科目 = 纯收付款/往来，按科目不该有票，这里也不给形式发票（不看金额）
  const planV = planByVoucher(vid);
  if (!planV.formAllowed) {
    throw err('PARAM_INVALID', planV.formBlockedReason || '本凭证借方没有成本费用科目，不能录形式发票');
  }

  const items = normalizeItems(opt);
  if (!items.length) throw err('PARAM_INVALID', '没有要生成的形式发票（金额必须大于 0）');

  const { date, code } = dateCode(opt);
  const totalCents = items.reduce((s, i) => s + i.amountCents, 0);
  const label = `凭证 ${String(v.period || '').padStart(2, '0')} 期 ${v.voucher_no || '--'} 号`;

  if (opt.apply !== true) {
    return {
      apply: false, voucherId: vid, book: v.book, docNo: label, formType: 'form', date, invoiceCode: code,
      items: items.map(it => Object.assign({}, it, { amountText: yuan(it.amountCents) })),
      totalCents,
      message: `预演：将在${label}上生成 ${items.length} 张形式发票，合计 ${yuan(totalCents)} 元；`
        + `票号按 ${date} 顺延（${code} → ${code}001 → …），票只挂本凭证（无 OA 单据）`,
    };
  }

  const made = makeAll({ voucherId: vid }, items, date, code);

  audit.logOperation({
    operationType: 'form_invoice_create_voucher', objectType: 'voucher', objectId: String(vid),
    before: null,
    after: {
      count: made.length, totalCents,
      invoices: made.map(m => ({
        invoiceId: m.id, invNo: m.invNo, invoiceCode: m.invoiceCode,
        amountCents: m.amountCents, subjectCode: m.subjectCode, summary: m.summary,
        ysInvoiceId: m.yishuiId,
      })),
    },
    operator: opt.operator || 'web',
  });

  // 采集到项目 + 算抵扣额（与单据链路同口径：形式发票税额恒 0 也必须让易税算一次，
  // 否则后续提交易税会被拦「缺少抵扣额」）
  let collect = null;
  if (opt.autoCollect !== false) {
    try {
      poolUpload.invalidatePoolIndex();
      const act = await yishuiAction.docAction({ voucherId: vid, action: 'auto', apply: true });
      const items2 = (act.items || []).map(x => ({ invNo: x.invNo, result: x.result, message: x.message }));
      const nos = new Set(made.map(m => m.invNo));
      const mine = items2.filter(x => nos.has(x.invNo));
      collect = {
        ok: (act.summary.failed || 0) === 0 && (act.summary.needUpload || 0) === 0
          && mine.every(x => x.result !== 'need_upload' && x.result !== 'failed'),
        summary: act.summary, items: items2,
      };
    } catch (e) {
      collect = { ok: false, error: e.message };
    }
  }

  return {
    ok: true, apply: true, voucherId: vid, book: v.book, docNo: label, formType: 'form',
    count: made.length, totalCents,
    invoices: made,
    invoice: made[0],
    yishui: { invoiceId: made[0].yishuiId, operateStatus: made[0].operateStatus, reused: made[0].reused },
    collect,
    note: collect && collect.ok
      ? `已在${label}上生成 ${made.length} 张形式发票、合计 ${yuan(totalCents)} 元，采集到项目并算好抵扣额（0）；票只挂在凭证上（本凭证无单据）`
      : `已生成 ${made.length} 张形式发票（易税已保存），采集到项目没成功，可在凭证详情再点「采集」重试`,
  };
}

/** 形式发票的「这张票冲的是哪一行科目」——建票时留的旁挂 json（2026-11-12 用户第 34 条）
 *
 * 起因：凭证 94 里办公费 600 / 食堂 −300 两张形式票，回写易税时都选了「办公费」。
 * 因为 yishuiActionService 的费用类型解析对「没有 OA 单据的票」只认「凭证唯一成本科目」兜底，
 * 而它取科目时卡了 `debit_cents > 0`，红字食堂行被排除 → 唯一成本科目变成办公费 → 两张都套办公费。
 * 形式票本来就知道自己是从哪一行推导出来的，直接按档取，比任何口径推断都准。
 *
 * @returns {{subjectCode:string, subjectName:string|null, subjectPath:string|null}|null}
 */
function subjectOfFormInvoice(invNo) {
  try {
    const f = path.join(IMG_DIR, `form_${String(invNo).trim()}.json`);
    if (!fs.existsSync(f)) return null;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!j || !j.subjectCode) return null;
    return {
      subjectCode: String(j.subjectCode),
      subjectName: j.subjectName ? String(j.subjectName) : null,
      subjectPath: j.subjectPath ? String(j.subjectPath) : null,
      subjectCodeHint: j.subjectCodeHint ? String(j.subjectCodeHint) : null,
    };
  } catch (e) { return null; }
}

module.exports = { create, createForVoucher, plan, planByVoucher, todayLocal, nextNo, VERSION, MAX_ITEMS, gapItems, subjectOfFormInvoice };
