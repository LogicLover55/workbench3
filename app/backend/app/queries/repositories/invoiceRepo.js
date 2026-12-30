'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 发票仓储：易税行与票面 upsert
// 铁律：deductible_cents 只从易税取（R-01），工作台不重算；deduction_status='confirmed' 后不再自动改
const { get, run, all } = require('../support/db');
const { now } = require('../support/date');

/**
 * 易税明细行 upsert（0017：源端 invoiceId 优先，六元组只兼容无 ID 旧快照）。
 *
 * 首次同步带 ID 的快照时，先认领一条六元组相同的旧行；同额第二行找不到可认领旧行
 * 才新增。因此 示例单号 的 120+40+40 会完整保留，且重复同步不膨胀。
 */
function upsertYishuiLines(lines) {
  let inserted = 0, existed = 0, adopted = 0;
  const ts = now();
  for (const l of lines) {
    const sourceId = l.invoiceId == null ? '' : String(l.invoiceId).trim();
    const sixArgs = [l.invNo, l.proId || '', l.keepNo || '', l.bookPeriod || '', l.bookNo || '', l.amountTax || 0];
    let ex = null;
    if (sourceId) {
      ex = get('SELECT id, cost_type FROM yishui_invoice_line WHERE source_invoice_id=?', [sourceId]);
      if (!ex) {
        ex = get(`SELECT id, cost_type FROM yishui_invoice_line
          WHERE (source_invoice_id IS NULL OR source_invoice_id='')
            AND inv_no=? AND IFNULL(pro_id,'')=? AND IFNULL(keep_no,'')=?
            AND IFNULL(book_period,'')=? AND IFNULL(book_no,'')=? AND IFNULL(amount_tax_cents,0)=?
          ORDER BY id DESC LIMIT 1`, sixArgs);
        if (ex) adopted++;
      }
    } else {
      ex = get(`SELECT id, cost_type FROM yishui_invoice_line
        WHERE inv_no=? AND IFNULL(pro_id,'')=? AND IFNULL(keep_no,'')=?
          AND IFNULL(book_period,'')=? AND IFNULL(book_no,'')=? AND IFNULL(amount_tax_cents,0)=?`, sixArgs);
    }
    if (ex) {
      existed++;
      if (sourceId) {
        // 同一源行的期间、号、状态可以变化；按稳定 ID 更新，不再制造一条新历史行。
        run(`UPDATE yishui_invoice_line SET
          inv_no=?,pro_id=?,pro_name=?,keep_no=?,book=?,book_period=?,book_no=?,
          amount_tax_cents=?,no_tax_cents=?,tax_cents=?,deduction_cents=COALESCE(?,deduction_cents),
          operate_status=COALESCE(?,operate_status),billing_date=?,seller=?,commodity=?,inv_type=?,
          cost_type=COALESCE(?,cost_type),cost_type_name=COALESCE(?,cost_type_name),
          source_invoice_id=?,fetched_at=? WHERE id=?`,
        [l.invNo, l.proId, l.proName, l.keepNo, l.book, l.bookPeriod, l.bookNo,
          l.amountTax, l.noTax, l.tax, l.deduction, l.operateStatus, l.billingDate,
          l.seller, l.commodity, l.invType, l.costType ?? null, l.costTypeName ?? null, sourceId, ts, ex.id]);
      } else if (l.costType !== undefined || l.costTypeName !== undefined) {
        // 无 ID 的旧通道只补费用类型，保持原有兼容行为。
        run(`UPDATE yishui_invoice_line SET
            cost_type = COALESCE(?, cost_type),
            cost_type_name = COALESCE(?, cost_type_name),
            operate_status = COALESCE(?, operate_status),
            deduction_cents = COALESCE(?, deduction_cents),
            fetched_at = ?
          WHERE id=?`, [l.costType, l.costTypeName, l.operateStatus, l.deduction, ts, ex.id]);
      }
      continue;
    }
    run(`INSERT INTO yishui_invoice_line
      (source_invoice_id,inv_no,pro_id,pro_name,keep_no,book,book_period,book_no,amount_tax_cents,no_tax_cents,
       tax_cents,deduction_cents,operate_status,billing_date,seller,commodity,inv_type,cost_type,cost_type_name,fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [sourceId || null, l.invNo, l.proId, l.proName, l.keepNo, l.book, l.bookPeriod, l.bookNo,
        l.amountTax, l.noTax, l.tax, l.deduction, l.operateStatus, l.billingDate,
        l.seller, l.commodity, l.invType, l.costType ?? null, l.costTypeName ?? null, ts]);
    inserted++;
  }
  return { inserted, existed, adopted };
}

/**
 * 票面 upsert。返回 {inserted, updated, unchanged, idByNo:Map}
 * 金额一律以易税为准覆盖；抵扣额只在易税有值时写入。
 */
function upsertInvoices(invoices) {
  let inserted = 0, updated = 0, unchanged = 0;
  const ts = now();
  const idByNo = new Map();
  for (const v of invoices) {
    // 查重先找 code 为空的行（现行同步口径）；找不到再按票号兜底——
    // 2026-11-05 修复：旧批次行带 invoice_code，条件索引 ux_invoice_code_no 与
    // ux_invoice_no_date_seller 是并集语义，两行能同时存在 → 同票号重复（38 组）。
    // 兜底命中旧行后照常更新票面，不再插入。
    let ex = get(`SELECT id, total_cents, tax_cents, amount_cents, deduction_status, deductible_cents
                  FROM invoice WHERE invoice_no=? AND IFNULL(invoice_code,'')=''`, [v.invoiceNo]);
    if (!ex) {
      ex = get(`SELECT id, total_cents, tax_cents, amount_cents, deduction_status, deductible_cents
                FROM invoice WHERE invoice_no=? ORDER BY id LIMIT 1`, [v.invoiceNo]);
    }
    if (!ex) {
      const res = run(`INSERT INTO invoice
        (invoice_code,invoice_no,invoice_date,seller_name,seller_tax_no,buyer_name,buyer_tax_no,
         invoice_type,amount_cents,tax_cents,total_cents,deductible_cents,source_type,
         collection_status,deduction_status,yishui_id,first_seen_at,last_seen_at,created_at,updated_at)
        VALUES (NULL,?,?,?,NULL,NULL,NULL,?,?,?,?,?,'yishui','collected','pending',NULL,?,?,?,?)`,
        [v.invoiceNo, v.invoiceDate, v.sellerName, v.invoiceType,
          v.amountCents, v.taxCents, v.totalCents, v.deductibleCents ?? null,
          ts, ts, ts, ts]);
      idByNo.set(v.invoiceNo, Number(res.lastInsertRowid));
      inserted++;
      continue;
    }
    idByNo.set(v.invoiceNo, ex.id);
    const sameAmount = ex.total_cents === v.totalCents && ex.tax_cents === v.taxCents && ex.amount_cents === v.amountCents;
    const canTouchDeduct = ex.deduction_status !== 'confirmed';
    const deductChanged = canTouchDeduct && v.deductibleCents != null && ex.deductible_cents !== v.deductibleCents;
    if (sameAmount && !deductChanged) { unchanged++; continue; }

    run(`UPDATE invoice SET invoice_date=?,seller_name=?,invoice_type=?,amount_cents=?,tax_cents=?,total_cents=?,
         ${deductChanged ? 'deductible_cents=?,' : ''} collection_status='collected',last_seen_at=?,updated_at=?
         WHERE id=?`,
      deductChanged
        ? [v.invoiceDate, v.sellerName, v.invoiceType, v.amountCents, v.taxCents, v.totalCents,
          v.deductibleCents, ts, ts, ex.id]
        : [v.invoiceDate, v.sellerName, v.invoiceType, v.amountCents, v.taxCents, v.totalCents, ts, ts, ex.id]);
    updated++;
  }
  return { inserted, updated, unchanged, idByNo };
}

/** 按票号找发票 id（T0 已用报账单号作 invoice_no） */
function idByInvoiceNo(no) {
  const r = get("SELECT id FROM invoice WHERE invoice_no=? AND IFNULL(invoice_code,'')=''", [no]);
  return r ? r.id : null;
}

/**
 * 找出「库里有、本次源里没有」的易税行（外部数据消失）。
 * 同步永不删除历史行，但必须显式暴露，供人工核查是否作废。
 */
/**
 * 本次易税查询未返回的票（→ invoice_line_vanished 异常）
 *
 * 2026-11-06 修正：原来按六元组（票号+项目+单号+期间+号+金额）比对，**回写易税改了期间/号之后**，
 * 本地那条旧行（期间为空）在新快照里必然对不上，于是每次同步都把已提交的票报成"消失"
 * （06-25/06-29 两张补助票提交后立刻被误报）。语义本来就该是"易税里还有没有这张票"，
 * 因此改成**票号级**判定：只要本次返回里出现过该票号，就不算消失；同票多行只报一次。
 */
function findVanished(lines) {
  const incoming = new Set(lines.map(l => String(l.invNo || '').trim()));
  const dbRows = all(`SELECT inv_no,pro_id,keep_no,book_period,book_no,amount_tax_cents,book
                      FROM yishui_invoice_line`).map(r => ({
    invNo: r.inv_no, proId: r.pro_id, keepNo: r.keep_no,
    bookPeriod: r.book_period, bookNo: r.book_no, amountTax: r.amount_tax_cents, book: r.book,
  }));
  const seen = new Set();
  return dbRows.filter(r => {
    const no = String(r.invNo || '').trim();
    if (!no || incoming.has(no) || seen.has(no)) return false;
    seen.add(no);
    return true;
  });
}

function stats() {
  return {
    total: get('SELECT COUNT(*) c FROM invoice').c,
    noRel: get(`SELECT COUNT(*) c FROM invoice i WHERE NOT EXISTS
      (SELECT 1 FROM invoice_voucher_relation r WHERE r.invoice_id=i.id)`).c,
    missingDeduct: get("SELECT COUNT(*) c FROM invoice WHERE deductible_cents IS NULL").c,
  };
}

// ============================================================
// P3 发票链路：OCR 建票、易税池回填、文件与关系
// ============================================================

/** 按票号找票（不限定有无代码） */
function findByNo(no) {
  return get('SELECT * FROM invoice WHERE invoice_no=?', [String(no)]);
}

/** 票的来源口径（与 schema.sql 里 invoice.source_type 的 CHECK 保持一致）
 *  以前这里是硬写字符串，2026-11-06 出现过 'manual_form' / 'yishui_upload' 这两个
 *  不在枚举里的值，SQLite 直接抛 `CHECK constraint failed` 给用户看。
 *  改成白名单后，写错会在入库前给出中文原因，避免再拿英文约束名当提示。 */
const SOURCE_TYPES = new Set(['attachment', 'upload', 'manual', 'yishui']);

/**
 * OCR 结果建票（不覆盖已有主体字段）
 * - 已存在 → 返回 {id, created:false}
 * - 不存在 → 建票，collection_status='not_collected'，deduction_status='pending'
 */
function upsertFromOcr(rec) {
  const ts = now();
  const sourceType = rec.sourceType || 'attachment';
  if (!SOURCE_TYPES.has(sourceType)) {
    throw Object.assign(
      new Error(`发票来源「${sourceType}」不在允许范围（附件识别 / 手工上传 / 手工登记 / 易税同步）`),
      { code: 'PARAM_INVALID' });
  }
  const ex = findByNo(rec.invNo);
  if (ex) return { id: ex.id, created: false };
  const res = run(`INSERT INTO invoice
    (invoice_code,invoice_no,invoice_date,seller_name,seller_tax_no,buyer_name,buyer_tax_no,
     invoice_type,amount_cents,tax_cents,total_cents,deductible_cents,source_type,
     collection_status,deduction_status,yishui_id,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,?,?,?)`,
    [rec.invCode || null, rec.invNo, rec.date || null, rec.seller || null, rec.sellerNo || null,
      rec.buyerName || null, null, rec.invType || null,
      rec.noTax == null ? null : Math.round(rec.noTax * 100),
      rec.tax == null ? null : Math.round(rec.tax * 100),
      rec.total == null ? null : Math.round(rec.total * 100),
      sourceType, 'not_collected', 'pending', ts, ts, ts, ts]);
  return { id: Number(res.lastInsertRowid), created: true };
}

/**
 * 补票面（2026-11-06）：形式发票是人工填的金额，命中已有票时 upsertFromOcr 不改票面，
 * 这里显式按传入值覆盖「价税合计 / 不含税 / 税额 / 日期 / 代码」。只用于人工登记的场景。
 */
function updateFace(invoiceId, { totalCents, date, invCode, taxCents = 0, yishuiId }) {
  const t = totalCents == null ? null : Math.round(Number(totalCents));
  run(`UPDATE invoice SET invoice_code=?, invoice_date=?, total_cents=?, amount_cents=?,
        tax_cents=?, last_seen_at=?, updated_at=? WHERE id=?`,
    [invCode || null, date || null, t, t, Math.round(Number(taxCents) || 0), now(), now(), Number(invoiceId)]);
  // 易税票 id：建票成功就要记下来，否则后续无法判断「易税里到底有没有这张票」
  // （2026-11-06 踩坑：形式发票建票成功但没写 yishui_id，被判成 invoice_not_in_yishui 假异常）
  if (yishuiId != null && String(yishuiId) !== '') {
    run('UPDATE invoice SET yishui_id=? WHERE id=?', [String(yishuiId), Number(invoiceId)]);
  }
  return get('SELECT id, invoice_no, invoice_code, invoice_date, total_cents, yishui_id FROM invoice WHERE id=?', [Number(invoiceId)]);
}

/** 文件挂到发票（一票可多文件；同路径唯一） */function linkFile(invoiceId, { filePath, fileHash = null, mime = null, source = 'oa_attachment', ocrStatus = 'done', ocrResult = null }) {
  const ex = get('SELECT id FROM invoice_file WHERE invoice_id=? AND file_path=?', [invoiceId, filePath]);
  if (ex) return { id: ex.id, existed: true };
  const res = run(`INSERT INTO invoice_file (invoice_id,file_path,file_hash,mime_type,source,ocr_status,ocr_result_json,created_at)
    VALUES (?,?,?,?,?,?,?,?)`,
    [invoiceId, filePath, fileHash, mime, source, ocrStatus,
      ocrResult == null ? null : JSON.stringify(ocrResult).slice(0, 20000), now()]);
  return { id: Number(res.lastInsertRowid), existed: false };
}

/** OA ↔ 发票关系（唯一键 oa_id+invoice_id；已存在则不动，人工确认的不覆盖） */
function linkOaInvoice(oaId, invoiceId, { source, confidence = null, matchedBy = null, ruleVersion = 'p3-v1' } = {}) {
  const ex = get('SELECT id, relation_source, confirmed FROM oa_invoice_relation WHERE oa_id=? AND invoice_id=?', [oaId, invoiceId]);
  if (ex) {
    if (ex.confirmed) return { id: ex.id, created: false, kept: true };
    if (ex.relation_source === source) return { id: ex.id, created: false, kept: true };
    run('UPDATE oa_invoice_relation SET relation_source=?,confidence=?,matched_by=?,rule_version=?,updated_at=? WHERE id=?',
      [source, confidence, matchedBy, ruleVersion, now(), ex.id]);
    return { id: ex.id, created: false, kept: false };
  }
  const ts = now();
  const res = run(`INSERT INTO oa_invoice_relation
    (oa_id,invoice_id,relation_source,confidence,matched_by,rule_version,confirmed,created_at,updated_at)
    VALUES (?,?,?,?,?,?,0,?,?)`,
    [oaId, invoiceId, source, confidence, matchedBy, ruleVersion, ts, ts]);
  return { id: Number(res.lastInsertRowid), created: true };
}

/**
 * 易税池回填：写抵扣额、发票代码、销方税号、登记状态
 * 铁律：deduction_status='confirmed'（人工已核对）的票，抵扣额不再自动改。
 * @returns {{updated:number, deductSet:number, missing:Array, enriched:number}}
 */
function applyPoolRow(p) {
  const ts = now();
  const ex = findByNo(p.invNo);
  if (!ex) return { hit: false };
  let enriched = 0, deductSet = 0;
  const sets = [], args = [];
  // 发票代码 / 销方税号：只在库内为空时补（OCR 拿不到，只能靠易税）
  if (p.invCode && !ex.invoice_code) {
    const clash = get("SELECT id FROM invoice WHERE invoice_code=? AND invoice_no=? AND id<>?", [p.invCode, p.invNo, ex.id]);
    if (!clash) { sets.push('invoice_code=?'); args.push(p.invCode); enriched++; }
  }
  if (p.sellerNo && !ex.seller_tax_no) { sets.push('seller_tax_no=?'); args.push(p.sellerNo); enriched++; }
  if (p.seller && !ex.seller_name) { sets.push('seller_name=?'); args.push(p.seller); enriched++; }
  if (p.invType && !ex.invoice_type) { sets.push('invoice_type=?'); args.push(p.invType); enriched++; }
  if (p.date && !ex.invoice_date) { sets.push('invoice_date=?'); args.push(p.date); enriched++; }
  // 已采集（出现在易税池即代表已采集）
  if (ex.collection_status !== 'collected') { sets.push("collection_status='collected'"); }

  // 抵扣额
  if (p.deductionCents != null && ex.deduction_status !== 'confirmed') {
    if (ex.deductible_cents !== p.deductionCents) {
      sets.push('deductible_cents=?'); args.push(p.deductionCents); deductSet++;
    }
  }
  if (!sets.length) return { hit: true, updated: 0, deductSet: 0, enriched: 0, id: ex.id };
  sets.push('last_seen_at=?', 'updated_at=?'); args.push(ts, ts, ex.id);
  run(`UPDATE invoice SET ${sets.join(',')} WHERE id=?`, args);
  return { hit: true, updated: 1, deductSet, enriched, id: ex.id };
}

/** 抵扣额状态：应可抵扣却无值 → missing；有值 → pending（待人工核对） */
function refreshDeductionStatus(deductibleTypes) {
  const list = deductibleTypes.map(t => `'${t}'`).join(',');
  const ts = now();
  // 仅对「已采集」的票判缺：未采集不是易税不给人，是还没进易税
  const miss = run(`UPDATE invoice SET deduction_status='missing', updated_at=?
    WHERE deduction_status<>'confirmed'
      AND collection_status='collected'
      AND IFNULL(tax_cents,0)>0
      AND IFNULL(deductible_cents,0)=0
      AND invoice_type IN (${list})`, [ts]);
  const pen = run(`UPDATE invoice SET deduction_status='pending', updated_at=?
    WHERE deduction_status<>'confirmed'
      AND NOT (collection_status='collected' AND IFNULL(tax_cents,0)>0
               AND IFNULL(deductible_cents,0)=0 AND invoice_type IN (${list}))`, [ts]);
  return { missing: miss.changes, pending: pen.changes };
}

/** 易税票面表 upsert（池 → yishui_invoice，记录登记状态与凭证号） */
function upsertYishuiInvoiceFromPool(p) {
  const ts = now();
  const ex = get('SELECT id FROM yishui_invoice WHERE invoice_no=?', [p.invNo]);
  const vals = [p.ysInvoiceId, p.invCode, p.date, p.sellerNo,
    p.noTax, p.tax, p.total, p.operateStatus, p.bookPeriod, p.bookNo, ts];
  if (!ex) {
    const r = run(`INSERT INTO yishui_invoice
      (ys_id,invoice_no,invoice_code,invoice_date,seller_tax_no,amount_cents,tax_cents,total_cents,
       collect_status,register_status,book_period,voucher_no,fetched_at)
      VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?,?)`,
      [p.ysInvoiceId, p.invNo, p.invCode, p.date, p.sellerNo, p.noTax, p.tax, p.total,
        p.operateStatus, p.bookPeriod, p.bookNo, ts]);
    return { inserted: true, id: Number(r.lastInsertRowid) };
  }
  run(`UPDATE yishui_invoice SET ys_id=COALESCE(?,ys_id), invoice_code=COALESCE(?,invoice_code),
        invoice_date=COALESCE(?,invoice_date), seller_tax_no=COALESCE(?,seller_tax_no),
        amount_cents=COALESCE(?,amount_cents), tax_cents=COALESCE(?,tax_cents),
        total_cents=COALESCE(?,total_cents), register_status=?, book_period=COALESCE(?,book_period),
        voucher_no=COALESCE(?,voucher_no), fetched_at=? WHERE id=?`,
    [...vals, ex.id]);
  return { inserted: false, id: ex.id };
}

/** 需票但无票关系的单据（P3 工作量指标） */
function docsWithoutInvoice(books) {
  const ph = books.map(() => '?').join(',');
  return get(`SELECT COUNT(*) c FROM oa_document d
    WHERE d.business_scope='in_scope' AND d.project IN (${ph})
      AND IFNULL(d.needs_invoice_final, d.needs_invoice_auto)=1
      AND NOT EXISTS (SELECT 1 FROM oa_invoice_relation r WHERE r.oa_id=d.id)`, books).c;
}

module.exports = {
  upsertYishuiLines, upsertInvoices, idByInvoiceNo, findVanished, stats,
  findByNo, upsertFromOcr, updateFace, linkFile, linkOaInvoice, applyPoolRow,
  refreshDeductionStatus, docsWithoutInvoice, upsertYishuiInvoiceFromPool,
};
