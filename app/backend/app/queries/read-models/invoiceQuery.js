'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 发票读模型：列表 / 详情 / 待确认抵扣 / 未认证台账
// 金额口径：deductible_cents 只取自易税（R-01），本层只读不算
const { all, get } = require('../support/db');
const cfgMod = require('../support/config');
const ledger = require('../support/rules').invoiceLedger;
const labels = require('../support/rules').labels;
const { keywordClause } = require('../searchSql');

// 已认证（20 已认证 / 25 已转出）。注意 10 已提交、15 已验收 都还没认证，见 rules/yishui-status.json
const YS_CERTIFIED = labels.yishuiStatuses('certified');
const YS_CERTIFIED_PH = YS_CERTIFIED.map(() => '?').join(',');

function paging(q = {}) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(q.pageSize) || 50));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function deductCfg() {
  const d = (cfgMod.load().rules || {}).deduction || {};
  return {
    deductibleTypes: d.deductibleTypes || ['01', '04', '08', '10', '31', '51', '61', 'M0'],
    nonDeductibleTypes: d.nonDeductibleTypes || ['32', 'T0', '95'],
  };
}

/**
 * 可抵扣展示口径（2026-11-04 用户反馈「很多专票显示 0」）
 *
 * 原因：deductible_cents 为 NULL 时前端 WB.yuan(null) 一律渲染 0.00，
 *      于是"易税还没给数"和"确实不可抵扣"看起来一模一样。
 * 处理：把 null 与 0 分开，并给出原因：
 *   amount   → 有数，直接显示金额
 *   zero     → 易税明确判 0（可抵扣票种但本票不可抵）
 *   pending  → 可抵扣票种、税额>0、易税还没认证（不是 20/25）→ 显示「待认证」
 *   missing  → 易税侧没给出抵扣额（数据缺口，需查易税）
 *   none     → 不可抵扣票种 / 无税额
 */
function deductView(row, dc) {
  const type = String(row.invoice_type || '');
  const ded = row.deductible_cents;
  const tax = Number(row.tax_cents || 0);
  const certified = YS_CERTIFIED.includes(String(row.ys_status || ''));
  const deductible = dc.deductibleTypes.includes(type);

  if (!deductible) {
    return {
      kind: 'none', label: '不可抵扣', cents: null, certified,
      note: dc.nonDeductibleTypes.includes(type)
        ? `${labels.invoiceType(type)}不产生进项抵扣（易税口径恒为 0）`
        : `${labels.invoiceType(type)}不在可抵扣范围内`,
    };
  }
  if (ded != null && Number(ded) > 0) {
    return { kind: 'amount', label: null, cents: Number(ded), certified, note: certified ? '易税已认证' : '易税已算抵扣额，票还没认证' };
  }
  if (ded != null && Number(ded) === 0) {
    return { kind: 'zero', label: '0', cents: 0, certified, note: '易税判定本票无可抵扣额' };
  }
  if (tax === 0) return { kind: 'none', label: '无税额', cents: null, certified, note: '票面无税额' };
  return certified
    ? { kind: 'missing', label: '缺数', cents: null, certified, note: '易税已认证但未返回抵扣额，需到易税核对' }
    : { kind: 'pending', label: '待抵扣', cents: null, certified, note: '易税还没算抵扣额，先在易税采集并算一次' };
}

function list(q = {}) {
  const { page, pageSize, offset } = paging(q);
  const where = ['1=1'], args = [];

  if (q.collectionStatus) { where.push('i.collection_status=?'); args.push(q.collectionStatus); }
  if (q.deductionStatus) {
    // ok = 易税已算出抵扣额（pending 是历史默认值、confirmed 是更早的人工确认），两者都算「已取到」
    if (q.deductionStatus === 'ok') where.push("i.deduction_status IN ('pending','confirmed')");
    else { where.push('i.deduction_status=?'); args.push(q.deductionStatus); }
  }
  if (q.type) { where.push('i.invoice_type=?'); args.push(q.type); }
  if (q.keyword) {
    const k = keywordClause(['i.invoice_no', 'i.seller_name', 'i.buyer_name'], q.keyword,
      { amountCols: ['i.total_cents', 'i.amount_cents'] });
    where.push(k.sql);
    args.push(...k.args);
  }
  // 账簿归属两条路：①挂在本账簿单据上 ②易税明细行标的就是本账簿
  // 只认第①条会让「还没挂单的票」在任何账簿视图里都看不到（2026-11-06：竹溪 1 张形式票查不到）
  if (q.book) {
    where.push(`(EXISTS (SELECT 1 FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
        WHERE r.invoice_id=i.id AND d.project=?)
      OR EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.book=?))`);
    args.push(q.book, q.book);
  }
  if (q.onlyMissingDeduction === '1' || q.onlyMissingDeduction === true) {
    where.push('i.deduction_status=\'missing\'');
  }

  const w = where.join(' AND ');
  const total = get(`SELECT COUNT(*) c FROM invoice i WHERE ${w}`, args).c;

  // 项目归属：按 books.json 的 inScope 逐账簿算（v2.1.40）。
  // 原来只写死 nh(proj_a)/fn(proj_b) 两列，梅园、枫林的票永远归成 null（显示"未关联"）。
  const scope = cfgMod.booksInScope();
  const bookSel = scope.map((_, i) =>
    `(SELECT COUNT(*) FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
        WHERE r.invoice_id=i.id AND d.project=?) bk${i}`).join(', ');

  const items = all(`SELECT i.id, i.invoice_code, i.invoice_no, i.invoice_date, i.seller_name,
      i.invoice_type, i.amount_cents, i.tax_cents, i.total_cents, i.deductible_cents,
      i.source_type, i.collection_status, i.deduction_status, i.yishui_id,
      IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l
         WHERE l.inv_no=i.invoice_no),'') ys_status,
      (SELECT h.batch_no FROM invoice_handover h WHERE h.invoice_id=i.id ORDER BY h.id DESC LIMIT 1) handover_batch,
      (SELECT h.handed_at FROM invoice_handover h WHERE h.invoice_id=i.id ORDER BY h.id DESC LIMIT 1) handover_at,
      (SELECT COUNT(*) FROM oa_invoice_relation r WHERE r.invoice_id=i.id) oa_count,
      (SELECT COUNT(*) FROM invoice_voucher_relation r WHERE r.invoice_id=i.id) voucher_count,
      ${bookSel}
    FROM invoice i WHERE ${w}
    ORDER BY i.invoice_date DESC, i.id DESC LIMIT ? OFFSET ?`,
  [...scope, ...args, pageSize, offset]);

  const dc = deductCfg();
  return {
    total, page, pageSize,
    items: items.map(x => {
      const hits = scope.filter((b, i) => Number(x['bk' + i] || 0) > 0);
      scope.forEach((_, i) => { delete x['bk' + i]; });
      return {
        ...x,
        // project：单一账簿给 key；跨项目给 'both'（沿旧字段）；projects 给完整列表
        project: hits.length === 0 ? null : (hits.length === 1 ? hits[0] : 'both'),
        projects: hits,
        certified: YS_CERTIFIED.includes(String(x.ys_status || '')),
        deduct: deductView(x, dc),
        handover: x.handover_batch ? { batchNo: x.handover_batch, handedAt: x.handover_at } : null,
      };
    }),
  };
}

function detail(id) {
  const i = get('SELECT * FROM invoice WHERE id=?', [Number(id)]);
  if (!i) return null;

  // 易税侧：明细行（抵扣额、记账期间/号都在行表）+ 汇总行（采集/登记状态）
  const ysLines = all(`SELECT id, inv_no, pro_id, pro_name, keep_no, book, book_period, book_no,
      amount_tax_cents, no_tax_cents, tax_cents, deduction_cents, operate_status, billing_date,
      seller, commodity, inv_type
    FROM yishui_invoice_line WHERE inv_no=? ORDER BY id`, [i.invoice_no]);

  const ysSummary = get(`SELECT ys_id, collect_status, register_status, book_period, voucher_no, fetched_at
    FROM yishui_invoice WHERE invoice_no=? ORDER BY id DESC LIMIT 1`, [i.invoice_no]);

  const files = all(`SELECT id, file_path, file_hash, mime_type, source, ocr_status, ocr_result_json, created_at
    FROM invoice_file WHERE invoice_id=? ORDER BY id`, [i.id]);

  const relations = all(`SELECT r.id AS relation_id, r.oa_id, r.relation_source, r.confidence,
      r.matched_by, r.confirmed, r.confirmed_at, d.doc_no, d.title, d.applicant, d.project,
      d.processing_status, d.amount_cents AS oa_amount_cents
    FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
    WHERE r.invoice_id=? ORDER BY r.confidence IS NULL, r.confidence DESC, r.id`, [i.id]);

  // 详情里的凭证：vanished 的保留（痕迹），由前端标「已删」，不算已记账
  const vouchers = all(`SELECT v.id, v.pk_voucher, v.book, v.period, v.voucher_no, v.voucher_date,
      v.summary, v.vanished_at, r.writeback_status
    FROM invoice_voucher_relation r JOIN ncc_voucher v ON v.id=r.voucher_id
    WHERE r.invoice_id=?`, [i.id]);

  const check = get(`SELECT checked, checked_by, checked_at, source, note, rule_version
    FROM deduction_check WHERE invoice_id=?`, [i.id]);

  const maxYs = ysLines.reduce((m, l) => {
    const v = String(l.operate_status || '');
    return v && (!m || Number(v) > Number(m)) ? v : m;
  }, '');
  const handovers = all(`SELECT batch_no, handed_at, handed_by, note
    FROM invoice_handover WHERE invoice_id=? ORDER BY id DESC`, [i.id]);

  return {
    id: i.id, invoiceCode: i.invoice_code, invoiceNo: i.invoice_no, invoiceDate: i.invoice_date,
    sellerName: i.seller_name, sellerTaxNo: i.seller_tax_no,
    buyerName: i.buyer_name, buyerTaxNo: i.buyer_tax_no, invoiceType: i.invoice_type,
    amountCents: i.amount_cents, taxCents: i.tax_cents, totalCents: i.total_cents,
    deductibleCents: i.deductible_cents,
    sourceType: i.source_type, collectionStatus: i.collection_status,
    deductionStatus: i.deduction_status, yishuiId: i.yishui_id,
    firstSeenAt: i.first_seen_at, lastSeenAt: i.last_seen_at,
    ysStatus: maxYs || null,
    certified: YS_CERTIFIED.includes(maxYs),
    deduct: deductView({
      invoice_type: i.invoice_type, deductible_cents: i.deductible_cents,
      tax_cents: i.tax_cents, ys_status: maxYs,
    }, deductCfg()),
    handovers,
    yishuiLines: ysLines, yishuiSummary: ysSummary || null,
    files, relations, vouchers, deductionCheck: check || null,
  };
}

/**
 * 待确认抵扣（以「单据」为索引，口径与状态机完全一致）
 *
 * 铁律：不另算一套免确认规则。直接调用 rules/status.needsDeductionAck，
 * 否则会出现"状态页说 138 张、发票页说 163 张"的双标准。
 * 默认只取 waiting_deduction 单据上的票（即用户真正要处理的清单）；
 * includeOther=1 时放开到全部在范围单据（诊断用）。
 */
/**
 * 缺抵扣额清单
 *
 * 2026-11-04 用户裁定：抵扣额由易税（税局接口）算出即生效，**不再有人工确认环节**。
 * 因此这里只列「易税没给数」的票（deduction_status='missing'），供财务去易税补认证方式；
 * 有值的票一律不再出现在待办里。
 */
function deductionPending(q = {}) {
  const cfgMod = require('../support/config');
  const cfg = { deduction: (cfgMod.load().rules.status || {}).deduction || {} };
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 200));

  const rows = all(`SELECT i.id, i.invoice_no, i.invoice_code, i.invoice_date, i.seller_name,
      i.invoice_type, i.tax_cents, i.total_cents, i.deductible_cents, i.deduction_status,
      i.collection_status,
      d.id AS oa_id, d.doc_no, d.project, d.processing_status
    FROM invoice i
    JOIN oa_invoice_relation r ON r.invoice_id = i.id
    JOIN oa_document d ON d.id = r.oa_id AND d.business_scope='in_scope'
    WHERE i.deduction_status='missing'
    ORDER BY i.invoice_date, i.id LIMIT 5000`, []);

  const seen = new Set();
  const items = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    items.push(r);
  }
  const trimmed = items.slice(0, limit);

  const byProject = {};
  for (const i of trimmed) byProject[i.project] = (byProject[i.project] || 0) + 1;
  const docCount = new Set(trimmed.map(i => i.oa_id)).size;

  return {
    total: items.length,
    returned: trimmed.length,
    docCount,
    byProject,
    skippedByExemption: all(`SELECT COUNT(*) c FROM invoice
      WHERE deduction_status <> 'missing' AND deductible_cents IS NOT NULL`)[0].c,
    scope: 'missing',
    exemptTypes: cfg.deduction.exemptTypes || [],
    skipZeroTax: cfg.deduction.skipZeroTax !== false,
    items: trimmed,
  };
}

/**
 * 未认证进项票台账（2026-11-04，模板见 config/rules/ledger.json）
 *
 * 入表条件（三条同时成立）：
 *   1) 票种属于可抵扣范围（deduction.json 的 deductibleTypes）
 *   2) 票面税额 > 0（没有进项可抵，认证无意义）
 *   3) 易税未认证：无明细行，或 operate_status 不属于 (20 已认证, 25 已转出)
 * 出表条件：易税变 20 已认证 / 25 已转出（税务会计认证完成）→ 自动消失，无需人工维护。
 *   注意 10 已提交、15 已验收 **仍需打印上交**，所以留在台账里（2026-11-06 纠正）。
 *
 * 台账列（11 列，与用户 Excel 完全一致）：
 *   序号｜所属单位｜凭证号码｜发票号码｜开票日期｜认证日期｜对方单位名称｜税率｜不含税金额｜税额｜进项价税合计
 * 认证日期留空由税务会计手填；「已上交」是另一件事，记在 invoice_handover（批次 + 日期）。
 */
function uncertified(q = {}) {
  const dc = deductCfg();
  const cfg = (cfgMod.load().rules || {}).ledger || {};
  const types = dc.deductibleTypes;
  const where = [
    `i.invoice_type IN (${types.map(() => '?').join(',')})`,
    'IFNULL(i.tax_cents,0) > 0',
    `IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no),'05')
       NOT IN (${YS_CERTIFIED_PH})`,
  ];
  const args = [...types, ...YS_CERTIFIED];

  // 账簿归属两条路：①挂在本账簿单据上 ②易税明细行标的就是本账簿
  // 只认第①条会让「还没挂单的票」在任何账簿视图里都看不到（2026-11-06：竹溪 1 张形式票查不到）
  if (q.book) {
    where.push(`(EXISTS (SELECT 1 FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
        WHERE r.invoice_id=i.id AND d.project=?)
      OR EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.book=?))`);
    args.push(q.book, q.book);
  }
  if (q.voucher) {
    where.push(`EXISTS (SELECT 1 FROM invoice_voucher_relation r WHERE r.invoice_id=i.id AND r.voucher_id=?)`);
    args.push(Number(q.voucher));
  }
  if (q.keyword) {
    const k = keywordClause(['i.invoice_no', 'i.seller_name'], q.keyword,
      { amountCols: ['i.total_cents', 'i.amount_cents'] });
    where.push(k.sql);
    args.push(...k.args);
  }
  if (q.handed === '1') where.push('EXISTS (SELECT 1 FROM invoice_handover h WHERE h.invoice_id=i.id)');
  if (q.handed === '0') where.push('NOT EXISTS (SELECT 1 FROM invoice_handover h WHERE h.invoice_id=i.id)');

  // 「必须已入账」（2026-11-11 用户第 3 条）：打印上交清单的票必须先有 NCC 凭证，
  // 否则台账里出现凭证号空白行，交出去税务会计也认不了。未入账的票等记账后再自动进表。
  const unbookedWhere = [...where, 'NOT EXISTS (SELECT 1 FROM invoice_voucher_relation r WHERE r.invoice_id=i.id)'];
  const unbookedArgs = [...args];
  where.push('EXISTS (SELECT 1 FROM invoice_voucher_relation r WHERE r.invoice_id=i.id)');

  const w = where.join(' AND ');
  const rows = all(`SELECT i.id, i.invoice_no, i.invoice_code, i.invoice_date, i.seller_name, i.passenger,
      i.tax_rate, i.buyer_name, i.invoice_type, i.amount_cents, i.tax_cents, i.total_cents, i.deductible_cents,
      IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no),'05') ys_status,
      (SELECT l.pro_name FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no ORDER BY l.id LIMIT 1) pro_name,
      (SELECT d.title FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
         WHERE r.invoice_id=i.id ORDER BY r.confidence DESC, r.id LIMIT 1) oa_title,
      (SELECT d.project FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
         WHERE r.invoice_id=i.id ORDER BY r.confidence DESC, r.id LIMIT 1) project,
      (SELECT v.fiscal_year FROM invoice_voucher_relation ivr JOIN ncc_voucher v ON v.id=ivr.voucher_id
         WHERE ivr.invoice_id=i.id AND v.vanished_at IS NULL LIMIT 1) v_year,
      (SELECT v.period FROM invoice_voucher_relation ivr JOIN ncc_voucher v ON v.id=ivr.voucher_id
         WHERE ivr.invoice_id=i.id AND v.vanished_at IS NULL LIMIT 1) v_period,
      (SELECT v.voucher_no FROM invoice_voucher_relation ivr JOIN ncc_voucher v ON v.id=ivr.voucher_id
         WHERE ivr.invoice_id=i.id AND v.vanished_at IS NULL LIMIT 1) v_no,
      (SELECT h.batch_no FROM invoice_handover h WHERE h.invoice_id=i.id ORDER BY h.id DESC LIMIT 1) handover_batch,
      (SELECT h.handed_at FROM invoice_handover h WHERE h.invoice_id=i.id ORDER BY h.id DESC LIMIT 1) handover_at
    FROM invoice i WHERE ${w}
    ORDER BY i.invoice_date, i.id`, args);

  const items = rows.map((r, idx) => {
    // 「所属单位」写项目名称（2026-12-01 用户口径）：账簿 → books.json 的 project；
    // 账簿未知时退回 OA 单据标题首段，再退易税项目名，最后才用公司名。
    const company = projectNameOf(r.project) || projectNameOf(q.book)
      || ledger.companyOf({
        title: r.oa_title, proName: r.pro_name,
        bookLabel: r.project ? bookLabel(r.project) : null,
      }, cfg);
    // 「对方单位名称」不允许为空：铁路/航空票票面无销方名称，按「乘车人+车票」显示
    const seller = (r.seller_name || '').trim();
    const sellerName = (seller && seller !== '空') ? seller
      : (r.passenger ? r.passenger + '车票' : '');
    return {
      seq: idx + 1,
      id: r.id,
      company,
      project: r.project || null,
      voucherNo: ledger.voucherText({ year: r.v_year, period: r.v_period, no: r.v_no }),
      invoiceNo: r.invoice_no,
      invoiceDate: r.invoice_date,
      certifyDate: null,               // 由税务会计手填，系统不造数
      sellerName,
      // 税率以票面为准（0020 回填）；票面无标注时退回按金额反算
      rate: r.tax_rate != null ? r.tax_rate + '%' : ledger.rateOf(r.amount_cents, r.tax_cents),
      amountCents: r.amount_cents,
      taxCents: r.tax_cents,
      totalCents: r.total_cents,
      invoiceType: r.invoice_type,
      deductibleCents: r.deductible_cents,
      ysStatus: r.ys_status,
      handover: r.handover_batch ? { batchNo: r.handover_batch, handedAt: r.handed_at } : null,
    };
  });

  const sum = (k, list) => list.reduce((s, x) => s + Number(x[k] || 0), 0);
  const handed = items.filter(x => x.handover);
  // 未入账（无 NCC 凭证）的票：不进台账、不打印，单独给数让页面能提示「还有 N 张等记账」
  const unbooked = get(`SELECT COUNT(*) c, IFNULL(SUM(i.tax_cents),0) t FROM invoice i WHERE ${unbookedWhere.join(' AND ')}`,
    unbookedArgs);
  return {
    columns: (cfg.columns || []).map(c => c.label),
    items,
    total: items.length,
    summary: {
      count: items.length,
      amountCents: sum('amountCents', items),
      taxCents: sum('taxCents', items),
      totalCents: sum('totalCents', items),
      handedCount: handed.length,
      pendingHandoverCount: items.length - handed.length,
      handedTaxCents: sum('taxCents', handed),
      unbookedCount: unbooked.c,
      unbookedTaxCents: unbooked.t,
    },
    byCompany: groupBy(items, 'company'),
  };
}

/** 账簿 key → 项目名称（books.json 的 project；取不到返回 null，让调用方逐级回退） */
function projectNameOf(key) {
  if (!key) return null;
  try {
    const b = (cfgMod.load().books.books || []).find(x => x.key === key);
    return b ? (b.project || b.label || null) : null;
  } catch (e) { return null; }
}

function bookLabel(key) {
  try {
    const b = (cfgMod.load().books.books || []).find(x => x.key === key);
    return b ? b.label : key;
  } catch (e) { return key; }
}

function groupBy(items, key) {
  const m = new Map();
  for (const it of items) {
    const k = it[key] || '未关联';
    const cur = m.get(k) || { key: k, count: 0, taxCents: 0, totalCents: 0, handed: 0 };
    cur.count++; cur.taxCents += Number(it.taxCents || 0); cur.totalCents += Number(it.totalCents || 0);
    if (it.handover) cur.handed++;
    m.set(k, cur);
  }
  return [...m.values()];
}

/** 上交批次清单（导出的表头要写批次与上交日期） */
function handoverBatches(q = {}) {
  const where = ['1=1'], args = [];
  if (q.book) {
    where.push(`(EXISTS (SELECT 1 FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
        WHERE r.invoice_id=h.invoice_id AND d.project=?)
      OR EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.book=?))`);
    args.push(q.book, q.book);
  }
  return all(`SELECT h.batch_no, MIN(h.handed_at) handed_at, COUNT(*) count,
      SUM(i.tax_cents) tax_cents, SUM(i.total_cents) total_cents
    FROM invoice_handover h JOIN invoice i ON i.id=h.invoice_id
    WHERE ${where.join(' AND ')}
    GROUP BY h.batch_no ORDER BY h.batch_no DESC LIMIT 50`, args);
}

module.exports = { list, detail, deductionPending, uncertified, handoverBatches, deductView };

