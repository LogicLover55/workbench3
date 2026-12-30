'use strict';
/**
 * 项目借款计息表解析（纯函数，口径全部来自 config/rules/oa-interest.json）
 *
 * 2026-12-25 项目负责人口径：
 *   - OA 单据：项目借款计息表（XMJKJSB*，含待审）；表单主字段（日期 / 编号 / 合计）+ 明细表；
 *   - 明细每行的「项目名称」用 books.json 的 keywords（exclude 优先）匹配账簿 key：
 *     松岭只显示松岭的行、竹溪只显示竹溪的行；匹配不上的行 book=null（仍保留，便于排查）。
 *   - 无 IO、不取系统时间、不 require 配置；字段名 / 正则全部由调用方注入 rules。
 */
const { needObj, needStr, re, parseCents, str, fmt } = require('./_kit');

const VERSION = 'interest-v1';
const W = 'oa-interest.json';

function squash(s) { return String(s == null ? '' : s).replace(/[\s\u3000]/g, ''); }

/** 账簿匹配（与 syncDaily#matchBook 同口径：exclude 优先，再 keywords，再项目全名互含） */
function matchBook(name, books) {
  const s = squash(name);
  if (!s) return null;
  for (const b of books || []) {
    const ex = (b.exclude || []).map(squash).filter(Boolean);
    if (ex.some(x => s.includes(x))) continue;
    const kws = (b.keywords && b.keywords.length ? b.keywords : [b.label]).map(squash).filter(Boolean);
    if (kws.some(k => s.includes(k))) return b.key;
    const pn = squash(b.project);
    if (pn && (s.includes(pn) || pn.includes(s))) return b.key;
  }
  return null;
}

/** 单据是否属于项目计息表（单号正则或标题正则任一命中；排除作废类状态） */
function docMatches(row, rules) {
  const c = needObj(rules, 'oaInterest', W);
  const no = String((row && row.docNo) || '');
  const title = String((row && row.title) || '');
  const status = String((row && row.status) || '');
  const hit = re(needStr(c, 'docNoPattern', W)).test(no) || re(needStr(c, 'titlePattern', W)).test(title);
  if (!hit) return false;
  if (c.excludeStatusPattern && re(c.excludeStatusPattern).test(status)) return false;
  return true;
}

/** 表单快照（oa_form.json 的 forms[fdId]）→ { date, code, totalCents, rows:[...] } */
function extract(form, rules, books) {
  const c = needObj(rules, 'oaInterest', W);
  const F = needObj(c, 'fields', W);
  const C = needObj(c, 'columns', W);
  const fields = (form && form.fields) || {};
  const tables = (form && form.tables) || {};

  const tableRe = re(needStr(c, 'tableNamePattern', W));
  const rawRows = [];
  for (const [name, list] of Object.entries(tables)) {
    if (!tableRe.test(name) || !Array.isArray(list)) continue;
    for (const rec of list) if (rec && typeof rec === 'object' && !Array.isArray(rec)) rawRows.push(rec);
  }

  let n = 0;
  const rows = rawRows.map((rec) => {
    const projectName = str(rec[C.project]);
    const row = {
      rowNo: ++n,
      projectName,
      book: matchBook(projectName, books),
      loanBalanceCents: parseCents(rec[C.loanBalance]),
      rate: str(rec[C.rate]),
      startDate: str(rec[C.startDate]),
      endDate: str(rec[C.endDate]),
      interestCents: parseCents(rec[C.interest]),
      remark: str(rec[C.remark]),
      raw: rec,
    };
    return row;
  }).filter(r => r.projectName || r.interestCents != null || r.loanBalanceCents != null);

  const interestSum = rows.reduce((s, r) => s + (Number.isInteger(r.interestCents) ? r.interestCents : 0), 0);
  const totalCents = parseCents(fields[F.total]);
  return {
    date: str(fields[F.date]) || null,
    code: str(fields[F.code]) || null,
    totalCents: totalCents != null ? totalCents : (rows.length ? interestSum : null),
    rows,
  };
}

/**
 * 项目计息生成凭证的分录计划（纯函数，2026-12-28 项目负责人口径：参考松岭 2026-09 第48号凭证）
 *   摘要：{quarter}季度项目借款计息（季度取计息表日期所在季度）
 *   借：660399 财务费用\其他财务费用（计息金额）
 *   贷：100501 内部往来\内行存款（计息金额），辅助核算 客商 = voucher.credit.aux.counterparty
 *   制单日期/期间：取计息表日期（doc.date，YYYY-MM-DD）；缺日期时用 today 兜底，两者都没有则阻断。
 *   现金流按 cashflow.json 统一口径挂到借方非货币资金行（支付类）。
 * @param {{row:{book?:string,interestCents?:number}, doc?:{date?:string}, rules:object, today?:string}} p
 * @returns {{ok:boolean, blockers:string[], summary:string, voucherDate:string, period:string, quarter:number, lines:object[]}}
 */
function voucherOf({ row, doc, rules, today }) {
  const c = needObj(rules, 'oaInterest', W);
  const V = needObj(c, 'voucher', W + '#voucher');
  const blockers = [];
  const book = str(row && row.book);
  const amount = row ? Number(row.interestCents) : NaN;
  if (!book) blockers.push('计息行未匹配到账簿（项目名称不在 books.json 关键词内）');
  if (!Number.isInteger(amount) || amount <= 0) blockers.push('计息金额缺失或不大于 0');

  const DM = /^(\d{4})-(0[1-9]|1[0-2])-([0-3]\d)/;
  const src = str(doc && doc.date) || str(today);
  const m = DM.exec(src);
  if (!m) blockers.push('计息表缺少日期，无法确定凭证日期');
  const year = m ? Number(m[1]) : 0;
  const month = m ? Number(m[2]) : 0;
  const voucherDate = m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  const period = m ? `${m[1]}-${m[2]}` : '';
  const quarter = month ? Math.floor((month - 1) / 3) + 1 : 0;
  const summary = quarter ? fmt(needStr(V, 'summaryTemplate', W + '#voucher'), { quarter }) : '';

  const lines = [];
  if (!blockers.length) {
    const D = needObj(V, 'debit', W + '#voucher');
    const C = needObj(V, 'credit', W + '#voucher');
    const base = { summary, amountCents: amount, cf: null, cfAmountCents: null, oaId: null, invoiceIds: [], kind: 'interest', manual: true };
    lines.push({ ...base, no: 1, side: 'debit', subjectCode: str(D.code), subjectName: str(D.name), aux: {} });
    lines.push({ ...base, no: 2, side: 'credit', subjectCode: str(C.code), subjectName: str(C.name), aux: { ...(C.aux || {}) } });
    require('./cashflow').apply(lines, {}, rules);
  }
  return { ok: blockers.length === 0, blockers, summary, voucherDate, period, quarter, lines };
}

module.exports = { VERSION, squash, matchBook, docMatches, extract, voucherOf };
