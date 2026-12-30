'use strict';
/**
 * 发票杂项三件套 —— 本地写入·组3（2026-12-02）：
 *   confirmDeduction : POST /api/invoices/:id/deduction  确认抵扣已核对（写库）
 *   link             : POST /api/invoices/:id/link       人工挂单据（写库）
 *   printTickets     : POST /api/invoices/print-tickets  生成发票票面 PDF（子进程写文件）
 *
 * 等价移植对象：legacy/v2_workbench2/backend/controllers/invoices.js
 *   #confirmDeduction / #link / #printTickets。
 *
 * 写锁范围的取舍（与 localwrite/invoices.js#handover 的写法不同，这里特意分开)：
 *   2.1 的 confirmDeduction/link 用的是"先用普通只读连接 get/all 查，只有真正写的那几行
 *   才包进 tx()"，并且 recalcDocs（状态重算）明确放在 tx() 外面单独调用（见 2.1 源文件）。
 *   本模块照抄这个顺序：预览阶段用一次性只读连接（dbm.open(cfg())，不升写锁），
 *   只有 apply===true 真正写的那一刻才开 withWriteTx；recalc 在 withWriteTx 返回、
 *   连接已关闭、改动已提交之后再调用——不能把 sync.recalc()（它自己会再开一个写连接）
 *   塞进当前这个 withWriteTx 的回调里，否则两个连接在同一把 BEGIN IMMEDIATE 锁上互相等待。
 *
 * recalc 的失败隔离：sync.recalc 对 docIds 做了"必须 in_scope"等更严格的校验（3.0 sync.recalc
 * 阶段 D 的既定行为，不是本模块引入的）。确认抵扣/挂单据这两个动作本身已经成功落库，
 * 不该因为"顺带重算"失败而让整个请求报错——所以 recalc 失败时只在返回体里带 recalcError，
 * 不 throw。这是本模块在"范围内、无先例"细节上的自主判断，记入报告。
 */
const { withWriteTx, now, logOperation, err, cfg } = require('./_core');
const dbm = require('../repo/db');

function readDb() { return dbm.open(cfg()); }

/** 该单据涉及的 oa_id 列表重算（recalc 失败不抛出，只报告） */
function recalcSafe(ids) {
  const list = (ids || []).filter(n => Number.isInteger(n) && n > 0);
  if (!list.length) return null;
  try {
    const sync = require('./sync');
    const r = sync.recalc({ docIds: list, apply: true });
    return { docs: r.docs, changed: r.changed, byStatus: r.byStatus };
  } catch (e) {
    return { error: e.message, docIds: list };
  }
}

/* ---------------- 1) 确认抵扣已核对 ---------------- */

function confirmDeduction({ params, body }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '发票 id 非法');
  const b = body || {};
  const apply = b.apply === true;

  const rd = readDb();
  let inv, chk;
  try {
    inv = rd.prepare('SELECT * FROM invoice WHERE id=?').get(id);
    if (!inv) throw err('NOT_FOUND', `发票不存在：${id}`);
    chk = rd.prepare('SELECT * FROM deduction_check WHERE invoice_id=?').get(id);
  } finally {
    rd.close();
  }

  if (inv.deductible_cents == null && Number(inv.tax_cents || 0) > 0) {
    throw err('BLOCKED_BY_CHECK',
      '该发票没有易税可抵扣额（deductible_cents 为空），需先到易税勾选认证方式并重取抵扣额');
  }
  if (chk && chk.checked === 1) {
    return {
      apply, unchanged: true, invoiceNo: inv.invoice_no,
      checkedAt: chk.checked_at, checkedBy: chk.checked_by,
      message: '该发票抵扣额已确认，无需重复确认',
    };
  }

  const preview = {
    apply, invoiceId: id, invoiceNo: inv.invoice_no,
    taxCents: inv.tax_cents, deductibleCents: inv.deductible_cents,
    before: { deductionStatus: inv.deduction_status, checked: !!(chk && chk.checked) },
    after: { deductionStatus: 'confirmed', checked: true },
  };
  if (!apply) return preview;

  const ts = now();
  const operator = b.operator || 'web';
  withWriteTx((db) => {
    db.prepare(`INSERT INTO deduction_check
        (invoice_id,tax_cents,deductible_cents,source,rule_version,checked,checked_by,checked_at,note,created_at,updated_at)
      VALUES (?,?,?, 'yishui', 'p3-manual-v1', 1, ?, ?, ?, ?, ?)
      ON CONFLICT(invoice_id) DO UPDATE SET
        checked=1, checked_by=excluded.checked_by, checked_at=excluded.checked_at,
        note=excluded.note, updated_at=excluded.updated_at`)
      .run(id, Number(inv.tax_cents || 0), Number(inv.deductible_cents || 0),
        operator, ts, b.note || null, ts, ts);
    db.prepare(`UPDATE invoice SET deduction_status='confirmed', updated_at=? WHERE id=?`).run(ts, id);
    logOperation(db, {
      operationType: 'confirm_deduction', objectType: 'invoice', objectId: id,
      before: { deductionStatus: inv.deduction_status },
      after: { deductionStatus: 'confirmed', deductibleCents: inv.deductible_cents },
      operator,
    });
  });

  const rd2 = readDb();
  let oaIds;
  try { oaIds = rd2.prepare('SELECT oa_id FROM oa_invoice_relation WHERE invoice_id=?').all(id).map(r => r.oa_id); }
  finally { rd2.close(); }
  preview.recalc = recalcSafe(oaIds);
  return preview;
}

/* ---------------- 2) 人工建立发票↔单据关系 ---------------- */

function link({ params, body }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '发票 id 非法');
  const b = body || {};
  const apply = b.apply === true;
  const oaId = Number(b.oaId);
  if (!Number.isInteger(oaId) || oaId <= 0) throw err('PARAM_INVALID', '需提供 oaId');

  const rd = readDb();
  let inv, oa, exists;
  try {
    inv = rd.prepare('SELECT * FROM invoice WHERE id=?').get(id);
    if (!inv) throw err('NOT_FOUND', `发票不存在：${id}`);
    oa = rd.prepare('SELECT id, doc_no, amount_cents FROM oa_document WHERE id=?').get(oaId);
    if (!oa) throw err('NOT_FOUND', `单据不存在：${oaId}`);
    exists = rd.prepare('SELECT id, relation_source, confirmed FROM oa_invoice_relation WHERE oa_id=? AND invoice_id=?').get(oaId, id);
  } finally {
    rd.close();
  }

  const preview = {
    apply, oaId, docNo: oa.doc_no, invoiceId: id, invoiceNo: inv.invoice_no,
    alreadyLinked: !!exists,
    amount: { oaCents: oa.amount_cents, invoiceCents: inv.total_cents },
  };
  if (exists) { preview.unchanged = true; return preview; }
  if (!apply) return preview;

  const ts = now();
  const operator = b.operator || 'web';
  withWriteTx((db) => {
    db.prepare(`INSERT INTO oa_invoice_relation
        (oa_id,invoice_id,relation_source,confidence,matched_by,rule_version,confirmed,confirmed_by,confirmed_at,created_at,updated_at)
      VALUES (?,?, 'manual', 100, 'api', 'p6-manual-v1', 1, ?, ?, ?, ?)`)
      .run(oaId, id, operator, ts, ts, ts);
    logOperation(db, {
      operationType: 'link_invoice', objectType: 'invoice', objectId: id,
      before: null, after: { oaId }, operator,
    });
  });

  preview.recalc = recalcSafe([oaId]);
  return preview;
}

/* ---------------- 3) 生成发票票面 PDF（子进程写文件，不是写库） ---------------- */

const fsn = require('node:fs');
const pathn = require('node:path');
const cp = require('node:child_process');

const ROOT3 = pathn.resolve(__dirname, '..', '..');   // FinanceWorkbench/app

/** 找 Python：优先环境变量，其次本机托管 venv（与 2.1 controllers/invoices.js#findPython 口径一致），最后交给 PATH */
function findPython() {
  const cands = require('../lib/selfpaths').pythonCandidates(process.env.WB_PYTHON);
  for (const p of cands) {
    if (!p) continue;
    if (/[\\/]/.test(p)) { if (fsn.existsSync(p)) return p; }
    else return p;
  }
  return null;
}

/** 当前应该用的 sqlite 文件绝对路径——与 backend/repo/db.js#open 解析逻辑保持一致（含 WB3_DB 重定向） */
function currentDbFile() {
  const c = cfg();
  return pathn.resolve(c.root, process.env.WB3_DB || c.app.db);
}

/**
 * body: { ids:[invoiceId]（勾选的发票主键，不是票号）, book?, apply?, outDir?, outName?, operator? }
 * 默认 dry-run：只回「将打印哪些票」。apply=true 才真正调用子进程写 PDF 文件（无 before/after
 * 概念，2.1 该接口本来就没有 apply 预演——本模块主动补一层预览，因为子进程重且无必要在
 * 预演阶段付出这个代价；记入报告，属于"本模块对无先例细节的自主判断"）。
 * 产出不是数据库行，不写 operation_log 的 before/after 字段（legacy 也没有这步审计），
 * 但仍记一条 operation_log，objectType='invoice_print_batch'，把结果摘要放 after_json
 * ——留痕"谁在什么时候打印过哪些票"，这是人工交接流程的一部分，值得审计。
 */
async function printTickets({ body }) {
  const b = body || {};
  const apply = b.apply === true;
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0);

  const rd = readDb();
  let nos;
  try {
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      nos = rd.prepare(`SELECT invoice_no FROM invoice WHERE id IN (${ph}) ORDER BY invoice_date, id`).all(...ids).map(r => r.invoice_no);
    } else if (b.book) {
      const Q = require('../app/queries');
      nos = Q.invoicesUncertified({ book: b.book }).items.map(x => x.invoiceNo);
    } else {
      throw err('PARAM_INVALID', '需提供 ids（勾选的发票主键）或 book');
    }
  } finally {
    rd.close();
  }
  if (!nos.length) throw err('PARAM_INVALID', '没有可打印的票');

  const preview = { apply, requested: nos.length, invoiceNos: nos.slice(0, 50) };
  if (!apply) {
    preview.note = '预演：未调用 Python 子进程，没有生成文件。apply:true 才会真正生成 PDF。';
    return preview;
  }

  const py = findPython();
  if (!py) throw err('ENV_MISSING', '未找到 Python 运行时，可设置环境变量 WB_PYTHON');

  const stamp = now().replace(/[-: ]/g, '').slice(0, 14);
  const outDir = b.outDir ? pathn.resolve(ROOT3, b.outDir) : pathn.join(ROOT3, 'tmp', 'print_tickets');
  const outName = b.outName || `tickets_${stamp}_${process.pid}.pdf`;
  const out = pathn.join(outDir, outName);
  fsn.mkdirSync(outDir, { recursive: true });

  const script = pathn.join(ROOT3, 'tools', 'make_ticket_pdf.py');
  const args = [script, `--db=${currentDbFile()}`, `--ids=${nos.join(',')}`, `--out=${out}`, '--force=1'];

  const operator = b.operator || 'web';
  let stdout = '';
  try {
    stdout = await new Promise((resolve, reject) => {
      cp.execFile(py, args, { cwd: ROOT3, timeout: 600000, maxBuffer: 8 * 1024 * 1024 },
        (e, so, se) => e
          ? reject(err('INTERNAL', String(se || so || e.message).slice(-800)))
          : resolve(so));
    });
  } catch (e) {
    throw err(e.code || 'INTERNAL', `生成票面 PDF 失败：${e.message}`);
  }

  const m = /RESULT_JSON=(\{.*\})\s*$/.exec(stdout.trim());
  let result = null;
  if (m) { try { result = JSON.parse(m[1]); } catch (e2) { /* 解析失败不阻断，仍返回原始 stdout */ } }

  withWriteTx((db) => {
    logOperation(db, {
      operationType: 'invoice_print_tickets', objectType: 'invoice_print_batch', objectId: stamp,
      before: null,
      after: result || { outPath: out, requested: nos.length, stdoutTail: stdout.slice(-500) },
      operator,
    });
  });

  // 2026-12-07 P4：交出文件，由 dispatch 直接以附件下发（与 2.1 一致：响应体即 PDF）。
  // 2.1 是「导出一份、打完就丢」，所以 path 交给 dispatch 读完即删，不落长期目录。
  if (!fsn.existsSync(out)) throw err('INTERNAL', `生成票面 PDF 失败：脚本未产出文件 ${out}`);
  return {
    ok: true, requested: nos.length, bytes: fsn.statSync(out).size,
    __file: { path: out, contentType: 'application/pdf', fileName: `发票_${stamp.slice(0, 8)}_${nos.length}张.pdf` },
  };
}

module.exports = { confirmDeduction, link, printTickets };
