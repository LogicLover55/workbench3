'use strict';
/**
 * P4 修订（2026-11-26）：列表类页面的服务端分页（只读）。
 *   GET /api/v3/list/:name?book&period&page&pageSize&keyword&sort&dir&f.<facet>=a,b
 *   - 数据取自 P3 同名只读查询（backend/app/queries，与 2.1 同 URL 接口同源），在服务端按 期间 / 关键字 / 维度筛选、排序、切页；
 *   - 返回 { total, page, pageSize, pages, items, facets, extra, periodApplied }，facets 为「关键字 + 期间」筛选后各维度计数（KPI 用）；
 *   - 原 2.1 同 URL 接口不变（兼容）；NCC 凭证不在此列（凭证页全量显示，见 /api/vouchers?pageSize=0）。
 *   只读：不写库、不调外部系统；结果进程内缓存 20 秒（?refresh=1 重算）。
 */
const PAGE_SIZES = [20, 50, 100, 200];
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const TTL_MS = 20000;
// 2026-12-28：OA 列表关键字段清洗（纯函数，口径在 oa-flow-layout.json#listColumns/listValueClean/receiptFeeRules）
const oaListFields = require('../../domain/rules/oaListFields');

const mon = s => (s ? String(s).slice(0, 7) : null);
const csv = v => (v == null || v === '' ? [] : String(v).split(',').map(s => s.trim()).filter(Boolean));
const isScalar = v => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const yuanOf = c => { const n = Math.round(Number(c)); const a = Math.abs(n); return (n < 0 ? '-' : '') + Math.floor(a / 100) + '.' + String(a % 100).padStart(2, '0'); };

/** 关键字：任一标量字段包含（金额字段 *Cents / *_cents 额外按元文本匹配） */
function matchKeyword(row, kw) {
  const k = String(kw || '').trim().toLowerCase();
  if (!k) return true;
  for (const [f, v] of Object.entries(row || {})) {
    if (v == null || !isScalar(v)) continue;
    if (String(v).toLowerCase().includes(k)) return true;
    if (/cents$/i.test(f) && Number.isFinite(Number(v)) && yuanOf(v).includes(k)) return true;
  }
  return false;
}

const pickPath = (o, p) => String(p).split('.').reduce((a, k) => (a == null ? a : a[k]), o);
function sortRows(rows, fields, dir) {
  if (!fields.length || !dir) return rows;
  const m = dir === 'desc' ? -1 : 1;
  const val = r => { for (const f of fields) { const v = pickPath(r, f); if (v !== undefined && v !== null && v !== '') return v; } return null; };
  const num = v => typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()));
  return rows.map((r, i) => [r, i, val(r)]).sort((x, y) => {
    if (x[2] == null && y[2] == null) return x[1] - y[1];
    if (x[2] == null) return 1; if (y[2] == null) return -1;
    const c = num(x[2]) && num(y[2]) ? Number(x[2]) - Number(y[2]) : String(x[2]).localeCompare(String(y[2]), 'zh-Hans-CN', { numeric: true });
    return (c * m) || (x[1] - y[1]);
  }).map(x => x[0]);
}

/** 页码与每页条数归一（非法值回默认，上限 500） */
function normPage(q) {
  const ps = Number(q.get('pageSize'));
  const pageSize = Number.isInteger(ps) && ps > 0 ? Math.min(MAX_PAGE_SIZE, ps) : DEFAULT_PAGE_SIZE;
  const pg = Number(q.get('page'));
  return { page: Number.isInteger(pg) && pg > 0 ? pg : 1, pageSize };
}

/** 分页切片（page 超出总页数时落到最后一页） */
function paginate(rows, page, pageSize) {
  const total = rows.length; const pages = Math.max(1, Math.ceil(total / pageSize));
  const p = Math.min(Math.max(1, page), pages);
  return { total, page: p, pageSize, pages, items: rows.slice((p - 1) * pageSize, p * pageSize) };
}

function createLists(cfg, db, deps) {
  const R = cfg.rules;
  const Q = () => require('../../app/queries');
  const model = deps.model;            // q => readModel（docById / monthOf）
  const v3items = deps.v3items;        // (q, key) => aggregates.items 的 data
  const OOS = R.invoiceMatch.formal.periodScope.status;
  const SELLER = R.invoiceMatch.sellerTaxMissing.flag;
  const all = (getPage, size) => { const out = []; let total = Infinity; for (let p = 1; out.length < total && p < 1000; p++) { const r = getPage(p, size); const it = r.items || []; total = Number(r.total) || 0; out.push(...it); if (!it.length) break; } return out; };
  const docMonth = (m, id) => { const d = m.docById.get(Number(id)); return d ? m.monthOf(d.business_date || d.completed_at) : null; };
  const invFlags = r => { const mv = r.matchV3 || {}; const f = []; if (mv.outOfScope === true || mv.status === OOS) f.push(OOS); if (mv.pendingSellerTax === true) f.push(SELLER); return f; };
  /** 「已闭环」口径与规则层一致：状态字典里 group=done 的（closed / not_applicable / no_action） */
  const isDone = r => ((R.status.states[r.status] || {}).group === 'done');
  /* 2026-12-29 项目计息与「范围」联动（用户反馈：项目计息与范围没有联动，已经记账的仍显示在未记账下）：
   *   与 oa-docs 同一套三档口径（见 oa-docs#viewFilter 注释）：
   *     unposted 未记账 = 还没有写入 NCC 的凭证（未生成凭证 / 只有本地草稿，草稿/待录入 NCC 都算未记账）；
   *     open     未闭环 = 已写入 NCC（行上带 voucher 凭证链）但尚未闭环；
   *     all      全部。 */
  const interestInView = (r, view) => {
    const hasVoucher = !!(r && r.voucher);
    if (view === 'unposted') return !hasVoucher;
    if (view === 'open') return hasVoucher && !r.voucher.closed;
    return true;
  };

  /**
   * 2026-12-28 形态 C：OA 列表行补清洗后的关键字段（只补 oa-docs 列表；纯函数口径见 domain/rules/oaListFields.js）。
   *   - listFields：按 oa-flow-layout.json#listColumns 取该流程业务列的值（文本清洗；money 列为整数分）；
   *   - listText：清洗后文本拼串（列表关键字搜索可用，matchKeyword 按行标量字段匹配）；
   *   - listSummary：全部视图单据列主行 =「流程类型 · 关键字段…」。
   *   派生来源：发票销方（v3_oa_invoice_relation → 发票 seller_name，易税采集后返回）；报销小类/对方单位/金额等行上已有。
   *   2026-12-29 补缺（项目负责人）：另带子表（v3_oa_document_subtable，材料类型=材料信息.名称）与
   *     合同评审引用（refField 如「合同评审」的标题 → 评审单 contract_no，大宗材料验收单合同编号）。
   */
  function enrichOaListRows(db, rows, R, book) {
    if (!Array.isArray(rows) || !rows.length) return;
    const ids = [...new Set(rows.map(r => r && r.oaId).filter(x => x != null))];
    const fieldsBy = new Map(); const sellerBy = new Map(); const subBy = new Map();
    const CH = 400;
    // 2026-12-29：列表列里 derive=reviewContractNo 的引用字段名（如「合同评审」）
    const refFields = new Set();
    for (const cols of Object.values((R.oaFlowLayout && R.oaFlowLayout.listColumns) || {})) {
      for (const c of (Array.isArray(cols) ? cols : [])) {
        if (c && c.derive === 'reviewContractNo' && c.refField) refFields.add(String(c.refField));
      }
    }
    for (let i = 0; i < ids.length; i += CH) {
      const part = ids.slice(i, i + CH);
      const ph = part.map(() => '?').join(',');
      for (const f of db.prepare(`SELECT oa_id, field_key, field_name, field_value FROM v3_oa_document_field WHERE oa_id IN (${ph}) ORDER BY id`).all(...part)) {
        let arr = fieldsBy.get(f.oa_id); if (!arr) { arr = []; fieldsBy.set(f.oa_id, arr); } arr.push(f);
      }
      for (const s of db.prepare(`SELECT r.oa_id, i.seller_name FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id = r.invoice_id
          WHERE r.oa_id IN (${ph}) AND IFNULL(i.seller_name, '') <> '' ORDER BY i.id`).all(...part)) {
        if (!sellerBy.has(s.oa_id)) sellerBy.set(s.oa_id, s.seller_name);
      }
      try {
        for (const s of db.prepare(`SELECT oa_id, table_name, row_json FROM v3_oa_document_subtable WHERE oa_id IN (${ph}) ORDER BY row_no`).all(...part)) {
          let rec = null; try { rec = JSON.parse(s.row_json || 'null'); } catch (e) { rec = null; }
          if (!rec || typeof rec !== 'object') continue;
          let m = subBy.get(s.oa_id); if (!m) { m = {}; subBy.set(s.oa_id, m); }
          (m[s.table_name] = m[s.table_name] || []).push(rec);
        }
      } catch (e) { /* 旧库未迁移子表：按无子表处理 */ }
    }
    // 合同评审引用 → 评审单 contract_no（按标题精确匹配评审流程单）
    const refTitleOf = new Map();
    const reviewTitles = new Set();
    if (refFields.size) {
      for (const row of rows) {
        for (const f of (fieldsBy.get(row.oaId) || [])) {
          if (f.field_key == null && refFields.has(String(f.field_name || ''))) {
            const v = String(f.field_value == null ? '' : f.field_value).trim();
            if (v) { refTitleOf.set(row.oaId, v); reviewTitles.add(v); break; }
          }
        }
      }
    }
    const reviewByTitle = new Map();
    if (reviewTitles.size) {
      const titles = [...reviewTitles];
      for (let i = 0; i < titles.length; i += 200) {
        const part = titles.slice(i, i + 200);
        const ph = part.map(() => '?').join(',');
        for (const d of db.prepare(`SELECT id, title FROM v3_oa_document WHERE process_type='review' AND title IN (${ph})`).all(...part)) {
          const cf = db.prepare(`SELECT field_value FROM v3_oa_document_field WHERE oa_id=? AND field_key='contract_no' AND TRIM(IFNULL(field_value,''))<>'' ORDER BY id LIMIT 1`).get(d.id);
          if (cf) reviewByTitle.set(d.title, cf.field_value);
        }
      }
    }
    for (const row of rows) {
      const refTitle = refTitleOf.get(row.oaId) || null;
      const reviewContractNo = (refTitle && reviewByTitle.get(refTitle)) || null;
      const out = oaListFields.listFieldsOf(row, fieldsBy.get(row.oaId) || [], R, {
        invoiceSeller: sellerBy.get(row.oaId) || null, book: row.project || book || null,
        subtables: subBy.get(row.oaId) || null, reviewContractNo,
      });
      row.listFields = out.listFields; row.listText = out.listText; row.listSummary = out.summary;
      // 非账务类（合同评审等业务列仍显示标题）也去掉【撤回/驳回…】前缀
      row.cleanTitle = oaListFields.stripPrefix(row.title, R) || row.title || null;
    }
  }

  /** name → { period?: (row, m) => 'YYYY-MM'|null, pull(sc, q) => {rows, extra}, facets: {k: row => v|v[]} } */
  const LISTS = {
    'oa-docs': {
      period: r => mon(r.businessDate || r.completedAt),
      // 2026-12-28：项目计息并入单据页签的筛选行（与流程类型筛选片同一层级）——
      //   筛选片上的条数 = 当前账簿的计息明细行数，随 oa-docs 列表一起返回（v3_oa_interest_row 按账簿计数）。
      pull: sc => {
        let interestCount = 0;
        try {
          interestCount = sc.book
            ? Number((db.prepare('SELECT COUNT(*) AS n FROM v3_oa_interest_row WHERE book = ?').get(sc.book) || {}).n) || 0
            : Number((db.prepare('SELECT COUNT(*) AS n FROM v3_oa_interest_row').get() || {}).n) || 0;
        } catch (e) { interestCount = 0; }
        const rows = all((page, pageSize) => Q().oaList({ project: sc.book, page, pageSize }), 500);
        // 2026-12-28 形态 C：给每行补清洗后的关键字段 listFields / 搜索文本 listText / 全部视图摘要 listSummary
        enrichOaListRows(db, rows, R, sc.book);
        return { rows, extra: { interestCount } };
      },
      facets: { status: r => r.status, processType: r => r.processType,
        // 2026-12-08：内部资金转账的「我发起的 / 我接收的」（仅 transfer 类型出值，其余为 null 不计）
        flowSide: r => r.flowSide || null },
      // 2026-12-22：单据范围三档（用户口径）：
      //   unposted 未记账 = 未写入凭证（非 done 且 voucherCount=0，草稿/待录入 NCC 都算未记账）
      //   open     未闭环 = 已写入凭证但未提交易税/回写/验收（非 done 且 voucherCount>0）
      //   all      全部
      // 不传 view（或 view=all）= 全部，服务端默认行为与改前一致（测试与旧调用不受影响）。
      viewFilter: (r, view) => {
        if (view === 'unposted') return !isDone(r) && !(r.voucherCount > 0);
        if (view === 'open') return !isDone(r) && (r.voucherCount > 0);
        return true;
      },
    },
    'oa-items': {
      pull: (sc, q) => { const d = v3items(q); return { rows: d.items || [], extra: { meta: d.meta || [] } }; },
      facets: { processType: r => r.processType || null, reasonKey: r => r.reasonKey, status: r => r.status || null },
      periodInFetch: true,
    },
    'reason-items': {
      pull: (sc, q) => { const d = v3items(q, q.get('reason')); return { rows: d.items || [], extra: { meta: d.meta || [] } }; },
      facets: { objectType: r => r.objectType },
      periodInFetch: true,
    },
    todos: {
      period: r => mon(r.businessDate || r.completedAt),
      pull: sc => ({ rows: all((page, pageSize) => Q().workbenchTodos({ project: sc.book, page, pageSize }), 500) }),
      // 2026-12-25：删掉 blocked（仅看阻断）维度——口径只是 status=exception，常年 0~1 条且已有「异常」状态卡覆盖
      facets: { status: r => r.status, processType: r => r.processType },
    },
    invoices: {
      period: r => mon(r.invoice_date || r.invoiceDate),
      pull: sc => ({ rows: all((page, pageSize) => Q().invoicesList({ book: sc.book, page, pageSize }), 200).map(r => ({ ...r, flags: [...new Set([...(Array.isArray(r.flags) ? r.flags : []), ...invFlags(r)])] })) }),
      facets: { flag: r => r.flags, invoiceType: r => r.invoice_type || r.invoiceType || null },
    },
    'invoices-uncertified': {
      pull: sc => { const d = Q().invoicesUncertified({ book: sc.book }); return { rows: d.items || [], extra: { summary: d.summary || null } }; },
      facets: {},
    },
    'invoices-accept': { pull: sc => { const d = Q().invoicesAcceptPending({ book: sc.book, limit: 100000 }); return { rows: Array.isArray(d) ? d : (d.items || []), extra: Array.isArray(d) ? {} : { ...d, items: undefined } }; }, facets: {} },
    'invoices-pool': { pull: sc => { const d = Q().invoicesPoolPending({ book: sc.book, limit: 100000 }); return { rows: d.items || [], extra: { ...d, items: undefined } }; }, facets: {} },
    'invoices-deduction': { pull: () => { const d = Q().invoicesDeductionPending({ limit: 500 }); return { rows: Array.isArray(d) ? d : (d.items || []), extra: Array.isArray(d) ? {} : { ...d, items: undefined } }; }, facets: {} },
    pending: {
      pull: () => { const d = Q().pendingPool(); const rows = [['needing', d.needing], ['inferred', d.inferred], ['ignored', d.ignored]].flatMap(([g, list]) => (Array.isArray(list) ? list : []).map(x => ({ ...x, _grp: g }))); return { rows, extra: { counts: d.counts || null } }; },
      facets: { group: r => r._grp, processType: r => r.processType || r.pt || r.process_type || null },
    },
    closure: {
      period: (r, m) => docMonth(m, r.oaId),
      pull: sc => { const d = Q().closureMatrix({ project: sc.book }); return { rows: d.items || [], extra: {} }; },
      facets: { state: r => (r.exempt ? 'exempt' : (r.closed ? 'closed' : 'open')), failed: r => (r.exempt ? [] : (r.checks || []).filter(c => !c.ok).map(c => c.key)) },
      checks: true,
    },
    exceptions: {
      pull: () => { const d = Q().workbenchExceptions({ pageSize: 500 }); return { rows: d.items || [], extra: { sourceTotal: d.total, byType: d.byType || [] } }; },
      facets: { exception_type: r => r.exception_type, object_type: r => r.object_type },
    },
    'vouchers-pending': { pull: sc => { const d = Q().vouchersPending({ book: sc.book, limit: 100000 }); return { rows: Array.isArray(d) ? d : (d.items || []) }; }, facets: { processType: r => r.processType || r.process_type || null } },
    'vouchers-drafts': {
      period: r => (r.fiscal_year ? `${r.fiscal_year}-${String(r.period || '').padStart(2, '0')}` : null),
      pull: sc => ({ rows: all((page, pageSize) => Q().vouchersDrafts({ book: sc.book, page, pageSize }), 200) }),
      facets: { status: r => r.status, unbalanced: r => ((Number(r.total_debit_cents) || 0) !== (Number(r.total_credit_cents) || 0) ? '1' : '0') },
    },
    'vouchers-binds': { pull: () => ({ rows: all((page, pageSize) => Q().vouchersBinds({ page, pageSize }), 200) }), facets: {} },
    // 2026-12-09 税金板块：预缴税金完税证明登记（直接读 v3_tax_prepay；只读，不进外部系统）
    'tax-prepay': {
      period: r => mon(r.period),
      pull: sc => {
        // 2026-12-09：带出草稿号与草稿状态 —— 生成后要在同一页签里看到「已生成 DR-xxx / 已写入 NCC」，
        //   并据此直接在行内核对、写入，不用跳「NCC 凭证」板块找（所见即所得）。
        const sql = `SELECT t.*, d.draft_no AS draft_no, d.status AS draft_status, d.ncc_num AS draft_ncc_num
          FROM v3_tax_prepay t LEFT JOIN voucher_draft d ON d.id = t.draft_id
          ${sc.book ? 'WHERE t.book=?' : ''} ORDER BY t.id DESC`;
        const rows = (sc.book ? db.prepare(sql).all(sc.book) : db.prepare(sql).all()).map(r => {
          let detail = [];
          try { detail = JSON.parse(r.rows_json || '[]'); } catch (e) { detail = []; }
          return {
            id: r.id, book: r.book, period: r.period, periodFrom: r.period_from, periodTo: r.period_to,
            payDate: r.pay_date, issueDate: r.issue_date, certNo: r.cert_no, voucherNo: r.voucher_no,
            taxpayerName: r.taxpayer_name, taxAuthority: r.tax_authority,
            totalCents: r.total_cents, rows: detail, remark: r.remark,
            filePath: r.file_path, fileName: r.file_name, status: r.status, draftId: r.draft_id,
            draftNo: r.draft_no || null, draftStatus: r.draft_status || null, draftNccNum: r.draft_ncc_num || null,
            ocrSource: r.ocr_source, note: r.note, createdAt: r.created_at,
            taxNames: [...new Set(detail.map(x => x.taxName).filter(Boolean))],
          };
        });
        return { rows };
      },
      facets: { status: r => r.status, tax: r => r.taxNames },
      // 2026-12-09：页签级「范围」（待生成 / 全部）。不传 view = 全部，与改前一致。
      // open 只留还没生成草稿的登记（status=recognized）——已作废的不算待办。
      viewFilter: (r, view) => (view === 'open' ? r.status === 'recognized' : true),
    },
    // 2026-12-25 项目计息板块：项目借款计息表（XMJKJSB）明细，按当前账簿只出该账簿对应的项目行
    // （抓取落表见 localwrite/oa_interest.js；行上的 book 在抓取时按项目名称匹配 books.json 得出）
    'oa-interest': {
      pull: sc => {
        const sql = `SELECT r.id AS row_id, r.doc_id, r.row_no, r.book, r.project_name, r.loan_balance_cents, r.rate,
            r.start_date, r.end_date, r.interest_cents, r.remark,
            d.doc_no, d.title, d.doc_date, d.doc_code, d.total_cents, d.applicant, d.oa_status, d.completed_at,
            iv.draft_id AS link_draft_id, vd.draft_no AS link_draft_no, vd.status AS link_draft_status,
            vd.ncc_pk_voucher AS link_draft_pk, vd.ncc_vanished_at AS link_draft_vanished
          FROM v3_oa_interest_row r JOIN v3_oa_interest_doc d ON d.id = r.doc_id
          LEFT JOIN v3_oa_interest_voucher iv ON iv.row_id = r.id
          LEFT JOIN voucher_draft vd ON vd.id = iv.draft_id
          ${sc.book ? 'WHERE r.book = ?' : ''}
          ORDER BY d.doc_date DESC, d.id DESC, r.row_no ASC`;
        const raw = sc.book ? db.prepare(sql).all(sc.book) : db.prepare(sql).all();
        // 2026-12-28：已有 NCC 凭证（历史手工入账，如松岭 2026-09 第48号 / 06期39号、竹溪 09期7号）：
        //   同账簿 + 计息表日期所在年月 + 借方金额相同 + 摘要含配置关键词 → 挂 postedVoucher 展示并视为已生成。
        const V = (R.oaInterest && R.oaInterest.voucher) || {};
        const kw = V.existingVoucher && V.existingVoucher.summaryKeyword;
        const posted = new Map();
        if (kw) {
          const vsql = `SELECT id, book, fiscal_year, period, voucher_no, voucher_date, summary, debit_cents
            FROM v3_ncc_voucher_active WHERE summary LIKE ?${sc.book ? ' AND book = ?' : ''}`;
          const vs = sc.book ? db.prepare(vsql).all(`%${kw}%`, sc.book) : db.prepare(vsql).all(`%${kw}%`);
          for (const v of vs) posted.set(`${v.book}|${v.fiscal_year}-${v.period}|${v.debit_cents}`, {
            id: v.id, voucherNo: v.voucher_no, date: v.voucher_date, summary: v.summary || '',
          });
        }
        // 2026-12-28 项目负责人口径（二次修订）：计息涉及发票（形式发票 T0）→ 进度/状态与凭证页同口径：
        //   已匹配 NCC 凭证 / 草稿已写入 NCC → 有 NCC 凭证，借 voucherQuery 凭证链取 易税(形式发票)/回写 实况；
        //   有未作废草稿（未写入）→ draft；否则 → pending。已闭环的状态码取 rowStatus.posted，未闭环的状态文案用凭证链 label。
        const RS = (R.oaInterest && R.oaInterest.rowStatus) || {};
        const WDS = new Set((RS.draftWrittenStatuses || []).map(String));
        const ST = (R.status && R.status.states) || {};
        const VQ = require('../../app/queries/read-models/voucherQuery');
        const chainOfVoucher = (vid) => {
          try {
            const d = VQ.voucherDetail(vid);
            if (!d || !d.chain) return null;
            const c = d.chain;
            return { id: d.id, closed: !!c.closed, block: c.block || null, label: c.label || '', yishui: c.yishui, writeback: c.writeback };
          } catch (e) { return null; }
        };
        const voucherIdOfPk = (pk) => {
          try { const v = db.prepare('SELECT id FROM v3_ncc_voucher_active WHERE pk_voucher=?').get(String(pk)); return v ? v.id : null; }
          catch (e) { return null; }
        };
        const rows = raw.map((r) => {
          const ym = r.doc_date ? String(r.doc_date).slice(0, 7) : '';
          const pv = ym ? posted.get(`${r.book}|${ym}|${r.interest_cents}`) : null;
          const activeDraft = !!(r.link_draft_id && r.link_draft_status && r.link_draft_status !== 'cancelled');
          const draftWritten = activeDraft && (WDS.has(String(r.link_draft_status)) || (!!r.link_draft_pk && !r.link_draft_vanished));
          const voucherExists = !!(pv || draftWritten);
          const vid = pv ? pv.id : (draftWritten && r.link_draft_pk ? voucherIdOfPk(r.link_draft_pk) : null);
          const chain = vid ? chainOfVoucher(vid) : null;
          // 兜底：草稿已写 NCC 但本地还没抓到凭证行（刚写/未同步）→ 按已闭环、易税/回写不明处理，不误报
          const voucher = voucherExists
            ? (chain || { id: vid, closed: true, block: null, label: (ST[RS.posted] || {}).label || '', yishui: null, writeback: null })
            : null;
          const status = voucher ? (voucher.closed ? RS.posted : null) : (activeDraft ? RS.draft : RS.pending);
          return {
            id: r.row_id, rowId: r.row_id, key: `${r.doc_id}:${r.row_id}`, docId: r.doc_id, docNo: r.doc_no, title: r.title,
            date: r.doc_date, docCode: r.doc_code, totalCents: r.total_cents,
            projectName: r.project_name, book: r.book, loanBalanceCents: r.loan_balance_cents, rate: r.rate,
            startDate: r.start_date, endDate: r.end_date, interestCents: r.interest_cents, remark: r.remark || '',
            applicant: r.applicant, oaStatus: r.oa_status, completedAt: r.completed_at,
            draftId: activeDraft ? r.link_draft_id : null,
            draftNo: activeDraft ? r.link_draft_no : null,
            draftStatus: activeDraft ? r.link_draft_status : null,
            postedVoucher: pv || null,
            status: status || null,
            voucher,
          };
        });
        return { rows };
      },
      facets: {},
      // 2026-12-29：范围三档对计息明细同样生效（未记账 / 未闭环 / 全部），口径与 oa-docs 一致
      viewFilter: (r, view) => interestInView(r, view),
    },
  };

  const cache = new Map();
  function base(name, q) {
    const L = LISTS[name]; const sc = { book: q.get('book') || q.get('project') || null, period: q.get('period') || null };
    // 2026-12-07：reason-items 有两种取数口径——按原因键（待办板用）与按异常类型出记录（异常中心卡片用），
    // 缓存键必须把 exception 也算进去，否则两张卡会互相串数据。
    const keyQ = name === 'reason-items' || name === 'oa-items' ? ['reason', 'exception', 'status', 'open'].map(k => q.get(k) || '').join('|') : '';
    const ck = `${name}|${sc.book || ''}|${L.periodInFetch ? sc.period || '' : ''}|${keyQ}`;
    const hit = cache.get(ck);
    if (hit && q.get('refresh') !== '1' && Date.now() - hit.at < TTL_MS) return hit;
    const v = { ...L.pull(sc, q), at: Date.now() };
    cache.set(ck, v);
    return v;
  }

  function list(q, name) {
    const L = LISTS[name];
    if (!L) return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: `未登记的列表：${name}` } } };
    const period = q.get('period') || null;
    const { rows: src, extra } = base(name, q);
    const m = L.period ? model(q) : null;
    const periodApplied = !!(period && (L.period || L.periodInFetch));
    let rows = src;
    if (period && L.period) rows = rows.filter(r => L.period(r, m) === period);
    const kw = q.get('keyword');
    if (kw) rows = rows.filter(r => matchKeyword(r, kw));
    // 2026-12-08：视图范围过滤（目前只有 oa-docs 用：view=open 去掉已闭环）。
    // 位置在 facets 计数**之前**：范围是对数据集的界定，不是筛选项——
    //   若放在 facets 之后，会出现「流程类型写着 内部资金转账 36，点进去只有 1 条」
    //   （36 是全量、1 条是未闭环内），用户无法判断哪个是真的。
    // 不传 view（或 view=all）= 全部，服务端默认行为与改前一致。
    if (L.viewFilter) { const view = q.get('view'); rows = rows.filter(r => L.viewFilter(r, view)); }
    // 2026-12-25 用户反馈（梅园 OA 全部视图点「报销流程」后数字对不上）：筛选片 / 状态卡的计数要跟着其他已选维度联动。
    //   改为标准分面计数：每个维度的计数 = 当前范围（期间/关键字/view）上应用「除自身以外」全部已选 f.* 筛选后的结果；
    //   列表本身再应用全部筛选。这样筛选片上的数字 = 点进去的条数，状态卡与流程片互相同步，不会再出现「显示 20、点进去 14」。
    const active = [];
    for (const [k, f] of Object.entries(L.facets)) { const want = csv(q.get('f.' + k)); if (want.length) active.push([k, want, f]); }
    const rowPass = (f, want) => r => { const v = f(r); return (Array.isArray(v) ? v : [v]).some(x => want.includes(String(x))); };
    const facets = {};
    for (const [k, f] of Object.entries(L.facets)) {
      const c = {};
      const others = active.filter(([k2]) => k2 !== k);
      const rs = others.length ? rows.filter(r => others.every(([, w, f2]) => rowPass(f2, w)(r))) : rows;
      for (const r of rs) { const v = f(r); for (const x of (Array.isArray(v) ? v : [v])) { if (x == null || x === '') continue; c[x] = (c[x] || 0) + 1; } }
      facets[k] = c;
    }
    let out = extra || {};
    // 2026-12-29：计息筛选片的条数随「范围」联动（口径 = 点进「项目计息」后当前范围能看到的行数；
    //   原先 pull 里的 interestCount 只按账簿计数、不看范围，未记账时仍把已记账的计息行算进来）。
    if (name === 'oa-docs') {
      try {
        const ir = base('oa-interest', q).rows;
        out = { ...out, interestCount: ir.filter(r => interestInView(r, q.get('view'))).length };
      } catch (e) { /* 保持 pull 里的兜底计数 */ }
    }
    if (L.checks) {      // 闭环矩阵：按检查项的通过/未通过计数（与 2.1 byCheck 同形；与 facets 同口径，在维度筛选之前计）
      const by = {};
      for (const r of rows) { if (r.exempt) continue; for (const c of r.checks || []) { if (!by[c.key]) by[c.key] = { key: c.key, label: c.label, pass: 0, fail: 0 }; if (c.ok) by[c.key].pass++; else by[c.key].fail++; } }
      out = { ...out, byCheck: Object.values(by) };
    }
    for (const [, want, f] of active) rows = rows.filter(rowPass(f, want));
    rows = sortRows(rows, csv(q.get('sort')), q.get('dir') === 'desc' ? 'desc' : (q.get('dir') === 'asc' ? 'asc' : null));
    const { page, pageSize } = normPage(q);
    const pg = paginate(rows, page, pageSize);
    // 2026-12-25 提速：OA 单据列表加载时，把当前页可打印的五类单据丢给后台预热（生成审批视图 PDF 进缓存），
    //   用户随后点「打印」直接命中缓存（~20ms）；只在生产库启用，失败/异常不影响列表返回。
    if (name === 'oa-docs' && pg.items && pg.items.length) {
      try { require('../../app/printPrewarm').kick(pg.items); } catch (e) { /* 预热不影响列表 */ }
    }
    return { ok: true, data: { name, scope: { book: q.get('book') || null, period }, periodApplied, ...pg, facets, extra: out, pageSizes: PAGE_SIZES } };
  }

  return { list, names: Object.keys(LISTS) };
}

module.exports = { createLists, paginate, normPage, matchKeyword, sortRows, PAGE_SIZES, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE };
