'use strict';
/**
 * 税金板块：预缴税金完税证明（2026-12-09）
 *
 *   POST /api/tax/prepay/upload        上传 PDF → 解析税种明细 → （apply）登记到 v3_tax_prepay
 *   POST /api/tax/prepay/:id/generate  按勾选的一份或多份登记生成凭证草稿（本地草稿，不写 NCC）
 *   POST /api/tax/prepay/:id/void      作废登记（已生成草稿的需先作废草稿）
 *   PUT  /api/tax/prepay/:id           修正税种行（人工指定科目/改金额）
 *
 * 口径（用户 2026-12-09 确认，取自历史凭证）：
 *   借 222113 预交增值税 / 222102 城建税 / 222103 教育费附加 / 222104 地方教育附加 / 222109 应交企业所得税
 *   贷 101201 其他货币资金\\外埠存款
 *   同期多份证明可合并一张凭证（松岭 10期28号 = 增值税附加 + 企业所得税 两份证明合并）。
 *   制单日期恒为生成当天（与全站一致），期间取税款所属期。
 *
 * 边界：只写 3.0 自己的表与 voucher_draft；写 NCC 仍在凭证页经网关，写易税与本模块无关。
 *      不猜税种科目：subjectMap 未命中一律阻断，界面上人工指定后才能生成。
 */
const fs = require('node:fs');
const path = require('node:path');
const { withWriteTx, now, logOperation, err } = require('./_core');

const APP = path.resolve(__dirname, '..', '..');
const TAX_DIR = path.join(APP, 'data', 'raw', 'tax');
const MAX_BYTES = 8 * 1024 * 1024;

const dbm = require('../repo/db');

function cfg() { return require('../app/config').load(); }
/** 只读查询用（plan/重复检查）：不占用写锁，不开事务 */
function readDb() { return dbm.open(cfg(), { write: false }); }
function rule() { return cfg().rules.taxPrepay; }
function parser() { return require('../lib/tax_prepay_pdf'); }
function projectNameOf(bookKey) {
  try { return require('../gateway/builders/ncc').projectNameOf((cfg().books.books || []).find(b => b.key === bookKey)); } catch (e) { return null; }
}

/** 税种 → 科目（精确优先，其次去空白包含匹配） */
function subjectOf(taxName) {
  const m = rule().subjectMap || {};
  const key = String(taxName || '').trim();
  if (m[key]) return { ...m[key], matched: key };
  const hit = Object.keys(m).find(k => key && (k.includes(key) || key.includes(k)));
  return hit ? { ...m[hit], matched: hit } : null;
}

/** 附上科目与项目辅助；未识别的照实标 unknownTax，不猜 */
function decorateRows(rows, bookKey) {
  const proj = projectNameOf(bookKey);
  const unknown = [];
  const out = (rows || []).map(r => {
    const s = subjectOf(r.taxName);
    const unknownTax = !s;
    if (unknownTax) unknown.push(r.taxName);
    return {
      ...r,
      subjectCode: r.subjectCode || (s && s.code) || null,
      subjectName: r.subjectName || (s && s.name) || null,
      auxProject: s ? !!s.auxProject : false,
      unknownTax,
      aux: s && s.auxProject && proj ? { project: proj } : {},
    };
  });
  return { rows: out, unknown };
}

function safeName(name) {
  const ext = (path.extname(String(name || '')) || '.pdf').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.pdf';
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `tax_${stamp}_${Math.random().toString(36).slice(2, 6)}${ext}`;
}

/**
 * 上传并解析。
 * body: { book, fileName, contentBase64, apply, operator, sourceNote }
 * 返回：{ parsed, blockers, warnings, saved|null }
 */
function upload({ body }) {
  const b = body || {};
  const apply = b.apply === true;
  const bookKey = String(b.book || '').trim();
  if (!bookKey) throw err('PARAM_INVALID', '需提供 book（账簿 key，如 proj_a）');
  if (!(cfg().books.books || []).some(x => x.key === bookKey)) throw err('PARAM_INVALID', `账簿 ${bookKey} 不在 books.json`);

  const raw = String(b.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!raw) throw err('PARAM_INVALID', '缺文件内容（contentBase64）');
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch (e) { throw err('PARAM_INVALID', 'base64 解码失败'); }
  if (!buf.length) throw err('PARAM_INVALID', '文件为空');
  if (buf.length > MAX_BYTES) throw err('FILE_TOO_LARGE', `文件 ${(buf.length / 1048576).toFixed(1)}MB 超过 8MB，请压缩后再传`);

  let parsed;
  try { parsed = parser().parsePdf(buf); } catch (e) {
    throw err('PARSE_FAILED', `完税证明解析失败：${e.message}`, { textTail: e.textTail || null });
  }
  const dec = decorateRows(parsed.rows, bookKey);
  const blockers = [];
  if (dec.unknown.length) {
    blockers.push(`税种「${[...new Set(dec.unknown)].join('、')}」未配置科目（config/rules/tax-prepay.json#subjectMap），请人工指定后再生成`);
  }
  if (!parsed.totalCents) blockers.push('解析出的合计金额为 0');
  if (!parsed.header.period) blockers.push('解析不出税款所属期，无法确定凭证期间');

  // 重复登记：同一账簿 + 同一完税证明编号只留一份（补票/重传都以它为准）
  let dup = null;
  if (parsed.header.certNo) {
    const rdb = readDb();
    try { dup = rdb.prepare('SELECT id,status,draft_id FROM v3_tax_prepay WHERE book=? AND cert_no=?').get(bookKey, parsed.header.certNo) || null; } finally { rdb.close(); }
  }

  const out = {
    apply: false,
    book: bookKey,
    fileName: b.fileName || null,
    sizeBytes: buf.length,
    header: parsed.header,
    rows: dec.rows,
    totalCents: parsed.totalCents,
    totalText: (parsed.totalCents / 100).toFixed(2),
    warnings: parsed.warnings || [],
    blockers,
    duplicate: dup,
    ocrSource: 'pdf-text',
  };
  if (!apply) {
    out.scopeNote = '未落库：本次只解析。核对无误后带 apply:true 再调一次才登记，随后才可生成草稿。';
    return out;
  }
  if (dup) {
    if (dup.status === 'draft_generated') {
      return { ...out, apply: false, saved: null, note: `该完税证明已登记（id ${dup.id}）并已生成草稿 ${dup.draft_id}，未重复登记` };
    }
    return { ...out, apply: false, saved: null, note: `该完税证明已登记（id ${dup.id}，${dup.status}），未重复登记` };
  }
  if (blockers.length) throw err('PREPAY_BLOCKED', blockers.join('；'), { blockers });

  // 落文件 + 登记（同一事务写表；文件在事务外先写，失败则删）
  fs.mkdirSync(TAX_DIR, { recursive: true });
  const fileName = safeName(b.fileName);
  const filePath = path.join(TAX_DIR, fileName);
  fs.writeFileSync(filePath, buf);
  const rel = path.relative(APP, filePath).replace(/\\/g, '/');

  const h = parsed.header;
  const saved = withWriteTx(db => {
    const ts = now();
    const res = db.prepare(`INSERT INTO v3_tax_prepay
      (book,period,period_from,period_to,pay_date,issue_date,cert_no,voucher_no,taxpayer_id,taxpayer_name,tax_authority,
       total_cents,rows_json,remark,file_name,file_path,file_size,ocr_source,ocr_json,status,note,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      bookKey, h.period, h.periodFrom, h.periodTo, h.payDate, h.issueDate, h.certNo, h.voucherNo,
      h.taxpayerId, h.taxpayerName, h.authority,
      parsed.totalCents, JSON.stringify(dec.rows), h.remark, String(b.fileName || fileName), rel, buf.length,
      'pdf-text', JSON.stringify({ header: h, rows: parsed.rows, warnings: parsed.warnings, textTail: parsed.rawTextTail }),
      'recognized', String(b.sourceNote || '').slice(0, 200) || null, String(b.operator || 'web'), ts, ts,
    );
    const id = Number(res.lastInsertRowid);
    logOperation(db, {
      operationType: 'tax.prepay.upload', objectType: 'tax_prepay', objectId: String(id),
      after: { book: bookKey, period: h.period, certNo: h.certNo, totalCents: parsed.totalCents, rows: dec.rows.length, file: rel },
      operator: String(b.operator || 'web'),
    });
    return { id, filePath: rel };
  });

  return { ...out, apply: true, saved };
}

/** 生成草稿用的行组装（纯函数，plan/preview 也用它） */
function composeLines(items, bookKey) {
  const R = rule();
  const proj = projectNameOf(bookKey);
  const blockers = [];
  const byTax = new Map();   // 科目 + 税种 → 金额（历史口径：一税种一行）
  for (const it of items) {
    for (const r of it.rows || []) {
      // 2026-12-09：subjectMap 未命中时，允许人工在「修正税种」里指定的科目生效
      //（rules 文案承诺「界面上可人工指定科目后再生成」，此前 composeLines 只认 taxName，人工指定永远无效）
      const s = subjectOf(r.taxName) || (r.subjectCode
        ? { code: String(r.subjectCode), name: r.subjectName || String(r.subjectCode), auxProject: !!r.auxProject }
        : null);
      if (!s) { blockers.push(`${it.cert_no || it.id}：税种「${r.taxName}」无科目映射（可在「修正税种」里人工指定科目）`); continue; }
      if (!Number.isInteger(r.amountCents) || r.amountCents <= 0) { blockers.push(`${it.cert_no || it.id}：${r.taxName} 金额异常（${r.amountCents}）`); continue; }
      const key = s.code;
      const cur = byTax.get(key) || { code: s.code, name: s.name, tax: r.taxName, amountCents: 0, auxProject: !!s.auxProject };
      cur.amountCents += r.amountCents;
      byTax.set(key, cur);
    }
  }
  const lines = [];
  let no = 0;
  const period = items[0].period;
  // 2026-12-09 用户定稿：摘要固定「开发票预缴税款」（不再带期间，口径见 config/rules/tax-prepay.json）
  const summary = String(R.summary || '开发票预缴税款').replace('{period}', String(period || ''));
  for (const v of byTax.values()) {
    lines.push({
      no: ++no, side: 'debit', subjectCode: v.code, subjectName: v.name,
      summary, amountCents: v.amountCents,
      aux: v.auxProject && proj ? { project: proj } : {},
      kind: 'taxPrepay',
    });
  }
  const total = [...byTax.values()].reduce((s, v) => s + v.amountCents, 0);
  if (total > 0) {
    lines.push({
      no: ++no, side: 'credit', subjectCode: String(R.credit.code), subjectName: String(R.credit.name),
      summary, amountCents: total, aux: {}, kind: 'taxPrepay',
    });
  }
  // 2026-12-09 修复「写入 NCC 失败：现金流量本币金额分析错误」：
  //   贷方 101201 其他货币资金\外埠存款 属货币资金科目，NCC 保存时强制做现金流量分析，
  //   分析额（0）≠ 货币资金发生额（38033.44）就抛 BusinessException。
  //   与 2.1 同口径：按借方分录顺序把货币资金发生额逐行填满（不按比例，避免零碎金额），
  //   税种科目 2221xx 由 cashflow.json 的 pickRules 命中 QAY「支付的各项税费」。
  //   放在 composeLines 里 → plan（预演）与 generate（落库）口径一致，界面能看到分析结果。
  const cfFix = require('../domain/rules/cashflow').apply(lines, {}, cfg().rules);
  return { lines, totalCents: total, blockers, summary, period, projectName: proj, cashflow: cfFix };
}

function loadItems(db, ids) {
  const list = ids.map(id => db.prepare('SELECT * FROM v3_tax_prepay WHERE id=?').get(Number(id))).filter(Boolean);
  return list.map(r => ({
    ...r,
    rows: (() => { try { return JSON.parse(r.rows_json || '[]'); } catch (e) { return []; } })(),
  }));
}

/** 预演：不落库 */
function plan({ body }) {
  const b = body || {};
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length) throw err('PARAM_INVALID', '需提供 ids（完税证明登记 id 数组）');
  const rows = (() => { const rdb = readDb(); try { return loadItems(rdb, ids); } finally { rdb.close(); } })();
  if (rows.length !== ids.length) throw err('NOT_FOUND', `有 ${ids.length - rows.length} 条登记不存在`);
  const blockers = [];
  for (const r of rows) {
    if (r.status === 'void') blockers.push(`#${r.id} 已作废`);
    if (r.status === 'draft_generated') blockers.push(`#${r.id} 已生成草稿（draft ${r.draft_id}），未作废前不能再生成`);
  }
  const book = rows[0].book;
  for (const r of rows) if (r.book !== book) blockers.push(`#${r.id} 账簿 ${r.book} 与 #${rows[0].id} 不同，不能合并`);
  const periods = [...new Set(rows.map(r => r.period))];
  if (periods.length > 1) blockers.push(`税款所属期不同（${periods.join('、')}），不能合并成一张凭证`);
  const payDates = [...new Set(rows.map(r => r.pay_date))];
  if (payDates.length > 1) blockers.push(`入库日期不同（${payDates.join('、')}），不能合并成一张凭证`);

  const c = composeLines(rows, book);
  blockers.push(...c.blockers);
  // 2026-12-09 用户定稿（方案 A）：制单日期 = 缴款入库日，不再取「生成当天」。
  //   ① 税金凭证按实际缴款记账，入库日就是资金流出的那天；
  //   ② 生成当天制单会让补记上期的凭证跨期（例：10 月税 12 月才生成 → 制单日期 12-09，
  //      NCC 保存报「日期不在会计期间」）。
  //   记账期间跟入库日所在月（NCC 硬约束：制单日期必须落在凭证期间内）；
  //   与税款所属期不同月时（跨月缴款，如 11 月税 12-01 才划款）给提示，不阻断。
  const voucherDate = String((rows[0] && rows[0].pay_date) || '').slice(0, 10) || now().slice(0, 10);
  const voucherPeriod = voucherDate.slice(0, 7) || c.period;
  const warnings = [];
  if (voucherPeriod !== c.period) {
    warnings.push(`入库日 ${voucherDate} 不在税款所属期 ${c.period} 内（跨月缴款），凭证期间按缴款月 ${voucherPeriod} 记`);
  }
  return {
    apply: false, book, period: c.period, voucherPeriod, voucherDate, warnings, summary: c.summary,
    items: rows.map(r => ({ id: r.id, certNo: r.cert_no, period: r.period, payDate: r.pay_date, totalCents: r.total_cents, status: r.status })),
    lines: c.lines, totalCents: c.totalCents, blockers, cashflow: c.cashflow,
    note: '预演：只组装分录，不写库。制单日期 = 缴款入库日，记账期间跟着缴款月（NCC 要求日期在期间内）。',
  };
}

/** 生成草稿 */
function generate({ body }) {
  const b = body || {};
  const pre = plan({ body: b });
  if (pre.blockers.length) throw err('PREPAY_BLOCKED', pre.blockers.join('；'), { blockers: pre.blockers });
  const operator = String(b.operator || 'web');
  const ids = pre.items.map(x => x.id);
  const bookKey = pre.book;

  // 校验分录（只读规则层；失败不阻断生成，只记在 validation 里——与 transfer_voucher 同立场）
  let validation = null;
  try {
    const svc = require('../app/queries/services/voucherDraftService');
    validation = svc.validateLines({ book: bookKey, lines: pre.lines, docs: [], draftId: null });
  } catch (e) { validation = { skipped: true, error: e.message }; }

  const out = withWriteTx(db => {
    const ts = now();
    const { nextDraftNo } = require('./voucher_generate');
    // 记账期间 = 缴款月（与制单日期同月，NCC 硬约束）；所属期只留在 meta 里做业务标注
    const bookPeriod = pre.voucherPeriod || pre.period;
    const fiscalYear = Number(String(bookPeriod || '').slice(0, 4)) || new Date().getFullYear();
    const draftNo = nextDraftNo(db, bookKey, bookPeriod);
    const lines = pre.lines.map((l, i) => ({ ...l, no: i + 1 }));
    const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + l.amountCents, 0);
    const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + l.amountCents, 0);
    if (debit !== credit) throw err('DRAFT_INVALID', `借贷不平（借 ${debit} / 贷 ${credit}），不落库`);

    const res = db.prepare(`INSERT INTO voucher_draft
      (draft_no,book,fiscal_year,period,voucher_date,source_type,oa_id,oa_ids,status,template_version,template_json,
       summary,attachment,meta_json,total_debit_cents,total_credit_cents,lines_json,validation_json,
       confirmed_by,confirmed_at,ncc_pk_voucher,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      draftNo, bookKey, fiscalYear, bookPeriod, pre.voucherDate || now().slice(0, 10), 'tax_prepay', null, null, 'draft',
      rule().version || null, JSON.stringify({ file: 'config/rules/tax-prepay.json', template: 'tax_prepay' }),
      pre.summary, Math.max(1, pre.items.length),   // 附件张数 = 合并的完税证明份数（松岭 10期28号 即 2 份）
      JSON.stringify({
        taxPrepay: {
          ids, certNos: pre.items.map(x => x.certNo).filter(Boolean), payDates: pre.items.map(x => x.payDate).filter(Boolean),
          taxPeriod: pre.period, bookPeriod,   // 税款所属期 vs 记账期间（跨月缴款时两者不同）
        },
        operator, generatedAt: ts, warnings: pre.warnings || [],
      }),
      debit, credit, JSON.stringify(lines), validation ? JSON.stringify(validation) : null,
      null, null, null, ts, ts,
    );
    const draftId = Number(res.lastInsertRowid);
    for (const id of ids) {
      db.prepare("UPDATE v3_tax_prepay SET status='draft_generated', draft_id=?, updated_at=? WHERE id=? AND status='recognized'").run(draftId, ts, id);
    }
    logOperation(db, {
      operationType: 'tax.prepay.generate', objectType: 'voucher_draft', objectId: String(draftId),
      after: { draftNo, book: bookKey, period: bookPeriod, taxPeriod: pre.period, voucherDate: pre.voucherDate, ids, debit, credit, lines: lines.length },
      operator,
    });
    return {
      apply: true, ok: true, draftId, draftNo, book: bookKey, period: bookPeriod, taxPeriod: pre.period,
      voucherDate: pre.voucherDate, warnings: pre.warnings || [],
      summary: pre.summary, totalDebitCents: debit, totalCreditCents: credit,
      lines, validation, ids,
      hint: `已生成草稿 ${draftNo}（${lines.length} 行，制单日期 ${pre.voucherDate}）。下一步在「NCC 凭证」核对后写入 NCC；本操作未连外部系统。`,
    };
  });
  return out;
}

/** 人工修正税种行（改金额/指定科目）——只允许 recognized 状态 */
function updateRows({ params, body }) {
  const b = body || {};
  const id = Number(params && params.id);
  if (!id) throw err('PARAM_INVALID', '缺 id');
  const rows = Array.isArray(b.rows) ? b.rows : null;
  if (!rows || !rows.length) throw err('PARAM_INVALID', '需提供 rows（税种明细数组）');
  if (b.apply !== true) return { apply: false, id, rows, note: '未保存：确认后才会保存' };

  return withWriteTx(db => {
    const r = db.prepare('SELECT * FROM v3_tax_prepay WHERE id=?').get(id);
    if (!r) throw err('NOT_FOUND', `登记 ${id} 不存在`);
    if (r.status !== 'recognized') throw err('BAD_STATE', `当前状态 ${r.status}，只有已解析待生成的可修正`);
    const clean = rows.map(x => ({
      taxName: String(x.taxName || '').trim(),
      itemName: x.itemName ? String(x.itemName) : null,
      periodFrom: x.periodFrom || r.period_from, periodTo: x.periodTo || r.period_to, payDate: x.payDate || r.pay_date,
      amountCents: Number.isInteger(x.amountCents) ? x.amountCents : Math.round(Number(x.amountCents) || 0),
      subjectCode: x.subjectCode || (subjectOf(x.taxName) || {}).code || null,
      subjectName: x.subjectName || (subjectOf(x.taxName) || {}).name || null,
      auxProject: x.auxProject != null ? !!x.auxProject : !!(subjectOf(x.taxName) || {}).auxProject,
      // 人工指定了科目就不再算「未识别」——否则 composeLines 之前的那道 unknownTax 是死路
      unknownTax: !(subjectOf(x.taxName) || x.subjectCode),
    }));
    const total = clean.reduce((s, x) => s + x.amountCents, 0);
    const ts = now();
    db.prepare('UPDATE v3_tax_prepay SET rows_json=?, total_cents=?, updated_at=? WHERE id=?').run(JSON.stringify(clean), total, ts, id);
    logOperation(db, {
      operationType: 'tax.prepay.updateRows', objectType: 'tax_prepay', objectId: String(id),
      before: { totalCents: r.total_cents, rows: (() => { try { return JSON.parse(r.rows_json).length; } catch (e) { return null; } })() },
      after: { totalCents: total, rows: clean.length }, operator: String(b.operator || 'web'),
    });
    return { apply: true, id, rows: clean, totalCents: total };
  });
}

/** 作废登记 */
function voidOne({ params, body }) {
  const id = Number(params && params.id);
  if (!id) throw err('PARAM_INVALID', '缺 id');
  const b = body || {};
  return withWriteTx(db => {
    const r = db.prepare('SELECT * FROM v3_tax_prepay WHERE id=?').get(id);
    if (!r) throw err('NOT_FOUND', `登记 ${id} 不存在`);
    if (r.status === 'void') return { apply: true, id, changed: false, note: '已经是作废状态' };
    if (r.status === 'draft_generated') {
      const d = db.prepare('SELECT id,status,draft_no FROM voucher_draft WHERE id=?').get(r.draft_id);
      if (d && d.status !== 'cancelled') {
        throw err('BAD_STATE', `已生成草稿 ${d.draft_no}（${d.status}），请先在凭证页作废草稿再作废本登记`);
      }
    }
    if (b.apply !== true) return { apply: false, id, note: '未保存：确认后才会作废', current: r.status };
    const ts = now();
    db.prepare("UPDATE v3_tax_prepay SET status='void', updated_at=? WHERE id=?").run(ts, id);
    logOperation(db, {
      operationType: 'tax.prepay.void', objectType: 'tax_prepay', objectId: String(id),
      before: { status: r.status, draftId: r.draft_id }, after: { status: 'void' },
      operator: String(b.operator || 'web'),
    });
    return { apply: true, id, changed: true };
  });
}

module.exports = { upload, plan, generate, updateRows, voidOne, subjectOf, composeLines, projectNameOf };
