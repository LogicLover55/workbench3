'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 备用金补足候选的「算一遍」（唯一口径实现，脚本与接口共用）
 *
 * 为什么抽出来：候选原来只是 tools/build_reserve_candidates.js 生成的一个 JSON 快照，
 * 关联单据在凭证页补挂了以后，快照还是旧的 → 页面一直显示「未关联」。
 * 现在接口每次请求都实时读库算一遍（70 张凭证、100 多张单据，几十毫秒），
 * 脚本只负责把结果落成 JSON 供离线查看/对比。
 *
 * 口径（2026-11-09 用户定，2026-12-23 补充预缴税款剔除）：
 *   候选 = NCC 凭证里「贷方含 101201 其他货币资金\外埠存款」的凭证（这笔钱是从备用金付出的）
 *         → 该凭证关联的 OA 单据（报销单/借款凭单）就是补足对象
 *   预缴税款 = 开发票预缴增值税/附加税/企业所得税直接划外埠存款的凭证（不是报销/借款单据）→ 剔除，不列候选
 *   已发起 = 历史 BYJBZ 备用金补足表里出现过的单据（data/reserve_issued.json，按 OA fdId / 单据号去重）
 *   已补过的单据剔除；一张凭证下的单据全补过 → 该凭证不再出现
 *   一张单据都没挂的凭证 → 仍然列出（linked:false），提示去关联，不能静默消失
 */
const fs = require('../support/fs');
const path = require('node:path');

const { OA_DATA } = require('../support/paths');
const ISSUED = path.join(OA_DATA, 'reserve_issued.json');

const { all } = require('../support/db');

const { booksConfig } = require('../support/config');

/** 2026-12-20 阶段 7：账簿标签从 config/books.json 动态取（新建账套无需改代码） */
function bookLabel(key) {
  const b = (booksConfig().books || []).find(x => x.key === key);
  return (b && b.label) || key;
}
const BOOK_LABEL = new Proxy({}, { get: (_, k) => (typeof k === 'string' ? bookLabel(k) : undefined) });

/** 业务类别：补足表下拉只有这几种，按单据标题前缀判 */
function kindOf(title, processType) {
  const t = String(title || '');
  if (/借款凭单|借款单/.test(t) || processType === 'loan') return '借款凭单';
  if (/差旅费用报销单|差旅费报销单|差旅申请单|携程/.test(t)) return '差旅费用报销';
  if (/招待费用报销单/.test(t)) return '招待费用报销';
  if (/车辆费用报销单|外部车辆费用报销单/.test(t)) return '车辆费用报销';
  if (/零星报销单/.test(t)) return '零星费用报销';
  return null;
}

/** OA 表单里「无/空/占位符」类取值不算事由 */
function usableReason(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/^[-—–_/／.。、]+$/.test(s)) return '';
  if (/^(无|空|暂无|未填|n\/?a)$/i.test(s)) return '';
  return s;
}

/**
 * 摘要（补足表「摘要」列）：优先 OA 表单事由，按语义字段依次兜底
 *   事由(reason) → 出差事由(travel_reason) → 资金用途(usage_detail) → 借款用途(loan_purpose)
 * 都没有才退回标题里的用途/清洗后的标题（见 2026-11-10：差旅单只在「出差事由」里填了内容）
 */
function summaryOf(title, reason, processType, alt) {
  const a = alt || {};
  const pick = usableReason(reason) || usableReason(a.travelReason) || usableReason(a.usageDetail) || usableReason(a.loanPurpose);
  if (pick) return pick;
  const t = String(title || '');
  if (processType === 'loan') {
    const m = t.match(/工程[-—]([^-—]+?)-[\d,]+\.\d{2}元/);
    if (m) return m[1];
    const m2 = t.match(/备用金借款|材料借款|物资租赁|保险|检测费/);
    if (m2) return m2[0];
  }
  if (/携程/.test(t)) return '携程对公差旅';
  return t.replace(/^【[^】]*】-/, '').slice(0, 40);
}

/**
 * 预缴税款凭证（2026-12-23 用户口径：不属于备用金补足对象，必须剔除）
 *   开发票预缴增值税/附加税/企业所得税是从外埠存款直接划走，不是报销/借款单据；
 *   判据：凭证摘要含「预缴」；或借方全部为 2221 应交税费科目（无费用/成本/往来/资产科目）。
 *   注：交印花税凭证（借 2221+6403，挂了备用金借款凭单）不算预缴，不剔。
 */
function isPrepayTaxVoucher(v) {
  if (/预缴/.test(String((v && v.summary) || ''))) return true;
  const codes = String((v && v.debit_codes) || '').split(',').map((s) => s.trim()).filter(Boolean);
  return codes.length > 0 && codes.every((c) => c.startsWith('2221'));
}

function readIssued() {
  if (!fs.existsSync(ISSUED)) return { forms: [], issuedDocs: [] };
  try { return JSON.parse(fs.readFileSync(ISSUED, 'utf8')); } catch (e) { return { forms: [], issuedDocs: [] }; }
}

/** 算一遍候选（只读库）
 *  @param {object} opt {book}  book 为空 = 全部账簿（脚本/离线核对用）；
 *                            工作台传当前项目，避免四个账簿的候选混在一张表里（2026-11-11 用户第 5 条）
 */
function build(opt = {}) {
  const book = opt.book ? String(opt.book) : null;
  const issued = readIssued();
  const issuedIds = new Set((issued.issuedDocs || []).map((x) => x.docId));
  const issuedNos = new Set(
    (issued.issuedDocs || [])
      .map((x) => (String(x.subject || '').match(/^[A-Z]{2,12}\(YS\)\d{9,}|^[A-Z]{2,12}\d{9,}/) || [''])[0])
      .filter(Boolean)
  );

  // 凭证：贷方含外埠存款（按账簿、期间、凭证号排序 —— 页面直接照这个顺序显示）
  // ⚠️ 必须排除 vanished（NCC 已删）：软标记只保痕迹，不能再进候选。
  //   实测 276（松岭 11 期 13 号，付示例人员C报销招待费 2,664.50，贷 101201）原本混在候选里。
  const vouchers = all(`
    SELECT v.id, v.book, v.period, v.voucher_no, v.voucher_date, v.summary,
           SUM(l.credit_cents) AS bank_cents,
           (SELECT GROUP_CONCAT(DISTINCT substr(x.subject_code, 1, 4))
              FROM ncc_voucher_line x WHERE x.voucher_id = v.id AND x.debit_cents > 0) AS debit_codes
      FROM ncc_voucher v
      JOIN ncc_voucher_line l ON l.voucher_id = v.id
     WHERE v.vanished_at IS NULL
       AND l.credit_cents > 0
       AND (l.subject_code LIKE '101201%' OR l.subject_path LIKE '%外埠存款%')
       ${book ? 'AND v.book = ?' : ''}
     GROUP BY v.id
     ORDER BY v.book, v.period, v.voucher_no`, book ? [book] : []);

  const items = [];
  const dropped = { issuedDocs: 0, noKind: 0, vouchersAllIssued: 0, noLink: 0, prepayVouchers: 0, prepayCents: 0 };

  for (const v of vouchers) {
    if (isPrepayTaxVoucher(v)) { dropped.prepayVouchers++; dropped.prepayCents += (v.bank_cents || 0); continue; }
    const docs = all(`
      SELECT DISTINCT d.id, d.doc_no, d.fd_id, d.process_type, d.title, d.applicant,
             d.amount_cents, d.business_date,
             (SELECT field_value FROM oa_document_field WHERE oa_id = d.id AND field_key = 'reason' AND TRIM(field_value) <> '' LIMIT 1) AS reason,
             (SELECT field_value FROM oa_document_field WHERE oa_id = d.id AND field_key = 'travel_reason' AND TRIM(field_value) <> '' LIMIT 1) AS travel_reason,
             (SELECT field_value FROM oa_document_field WHERE oa_id = d.id AND field_key = 'usage_detail' AND TRIM(field_value) <> '' LIMIT 1) AS usage_detail,
             (SELECT field_value FROM oa_document_field WHERE oa_id = d.id AND field_key = 'loan_purpose' AND TRIM(field_value) <> '' LIMIT 1) AS loan_purpose,
             r.allocation_cents
        FROM oa_voucher_relation r
        JOIN oa_document d ON d.id = r.oa_id
       WHERE r.voucher_id = ?
       ORDER BY d.business_date, d.doc_no`, [v.id]);

    const base = {
      id: `V${v.id}`,
      voucherId: v.id,
      book: v.book,
      bookLabel: bookLabel(v.book),
      period: `${v.voucher_date ? v.voucher_date.slice(0, 4) : ''}-${v.period}`,
      periodNo: v.period,
      voucherNo: v.voucher_no,
      voucherDate: v.voucher_date,
      summary: v.summary,
      bankCents: v.bank_cents || 0,
    };

    const rows = [];
    for (const d of docs) {
      if (issuedIds.has(d.fd_id) || issuedNos.has(d.doc_no)) { dropped.issuedDocs++; continue; }
      const kind = kindOf(d.title, d.process_type);
      if (!kind) { dropped.noKind++; continue; }
      rows.push({
        docNo: d.doc_no,
        fdId: d.fd_id,
        title: d.title,
        person: d.applicant || '',
        date: (d.business_date || '').slice(0, 10),
        payDate: v.voucher_date || '',
        amountCents: d.allocation_cents != null ? d.allocation_cents : (d.amount_cents || 0),
        docCents: d.amount_cents || 0,
        kind,
        processType: d.process_type,
        summary: summaryOf(d.title, d.reason, d.process_type, {
          travelReason: d.travel_reason, usageDetail: d.usage_detail, loanPurpose: d.loan_purpose,
        }),
        chengxi: /携程/.test(d.title || ''),
      });
    }

    const linked = docs.length > 0;      // 关联过单据（哪怕都已补过）
    if (!linked) dropped.noLink++;
    if (linked && !rows.length) { dropped.vouchersAllIssued++; continue; }  // 单据全补过 → 不显示

    items.push({
      ...base,
      linked,
      docCount: rows.length,
      totalCents: rows.reduce((s, x) => s + x.amountCents, 0),
      bankCents: base.bankCents,
      docs: rows,
    });
  }

  // 疑点：日期早于「第一张历史补足表的结束日」却从没进过补足表的单据（页面不再常驻显示，留数据备查）
  const firstFormEnd = (issued.forms || []).map((f) => f.periodTo).filter(Boolean).sort()[0] || '';
  const earlyUncovered = [];
  if (firstFormEnd) {
    for (const v of items) for (const d of v.docs) {
      if (d.date && d.date < firstFormEnd) earlyUncovered.push(d);
    }
  }

  const unlinked = items.filter((x) => !x.linked);
  return {
    generatedAt: new Date().toLocaleString('sv-SE'),
    basis: '凭证贷方含 101201 外埠存款 → 关联 OA 单据；剔除预缴税款凭证；排除历史备用金补足表已含单据',
    issued: {
      formCount: (issued.forms || []).length,
      docCount: issuedIds.size,
      forms: (issued.forms || []).map((f) => ({
        docNo: f.docNo, createTime: f.createTime, itemCount: (f.items || []).length, total: f.total,
      })),
    },
    earlyUncovered: {
      before: firstFormEnd,
      docs: earlyUncovered.length,
      cents: earlyUncovered.reduce((s, x) => s + x.amountCents, 0),
      sample: earlyUncovered.slice(0, 30).map((d) => ({ docNo: d.docNo, date: d.date, person: d.person, amountCents: d.amountCents })),
    },
    counts: {
      vouchers: items.length,
      docs: items.reduce((s, x) => s + x.docCount, 0),
      cents: items.reduce((s, x) => s + x.totalCents, 0),
      unlinked: unlinked.length,
      unlinkedCents: unlinked.reduce((s, x) => s + x.bankCents, 0),
      vouchersAllIssued: dropped.vouchersAllIssued,
      droppedIssuedDocs: dropped.issuedDocs,
      droppedNoKind: dropped.noKind,
      droppedNoLink: dropped.noLink,
      droppedPrepayVouchers: dropped.prepayVouchers,
      droppedPrepayCents: dropped.prepayCents,
    },
    items,
  };
}

module.exports = { build, kindOf, summaryOf, isPrepayTaxVoucher, BOOK_LABEL, bookLabel };
