'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 易税批量验收（2C 行级版）
 * 清单、选择、外部报文、回读结果和本地更新都绑定 source_invoice_id。
 * 无 ID 的历史行仅在一票一个待验收逻辑行时兼容；多行必须明确选择，不猜第一行。
 */
const path = require('node:path');
const fs = require('../support/fs');
const { execFileSync } = require('../support/deny').child_process;
const { all, run: runSql, tx } = require('../support/db');
const { now } = require('../support/date');
const audit = require('../repositories/auditRepo');
const labels = require('../support/rules').labels;

const { APP_ROOT, SNAPSHOT, V21_TOOLS } = require('../support/paths');
const ACCEPT_TOOL = path.join(V21_TOOLS, 'yishui_accept.mjs');
const VERSION = 'yishui-accept-v2-line';
const PENDING_STATUS = '10';

function err(code, message) {
  return Object.assign(new Error(message), { code });
}

/** 新源端行优先；旧快照只在整票没有源端行时保留，并按票号+金额折叠。 */
const LOGICAL_LINE = `(
  IFNULL(l.source_invoice_id,'')<>''
  OR (
    NOT EXISTS (SELECT 1 FROM yishui_invoice_line x
      WHERE x.inv_no=l.inv_no AND IFNULL(x.source_invoice_id,'')<>'')
    AND l.id=(SELECT MAX(x2.id) FROM yishui_invoice_line x2
      WHERE x2.inv_no=l.inv_no AND IFNULL(x2.source_invoice_id,'')=''
        AND IFNULL(x2.amount_tax_cents,0)=IFNULL(l.amount_tax_cents,0))
  )
)`;

function pendingWhere(opt = {}) {
  const wh = [`l.operate_status=?`, LOGICAL_LINE];
  const args = [PENDING_STATUS];
  if (opt.book) { wh.push('l.book=?'); args.push(opt.book); }
  return { sql: wh.join(' AND '), args };
}

function mapRow(r) {
  return {
    id: r.line_id,
    invoiceId: r.invoice_id,
    sourceInvoiceId: r.source_invoice_id || null,
    invoiceNo: r.invoice_no,
    invoiceDate: r.invoice_date,
    sellerName: r.seller_name || '',
    invoiceType: r.invoice_type || '',
    invoiceTypeLabel: labels.invoiceType(r.invoice_type),
    totalCents: r.line_total_cents,
    taxCents: r.line_tax_cents,
    deductibleCents: r.line_deduction_cents,
    invoiceTotalCents: r.invoice_total_cents,
    book: r.book || null,
    bookLabel: labels.book(r.book),
    proName: r.pro_name || '',
    keepNo: r.keep_no || '',
    ysStatus: r.operate_status || null,
    ysStatusLabel: r.operate_status ? labels.yishui(r.operate_status) : '未入池',
  };
}

function queryPending(opt = {}) {
  const w = pendingWhere(opt);
  const limit = Math.min(Math.max(Number(opt.limit || 300), 1), 1000);
  const select = `SELECT l.id line_id,l.source_invoice_id,l.inv_no invoice_no,
      l.amount_tax_cents line_total_cents,l.tax_cents line_tax_cents,
      l.deduction_cents line_deduction_cents,l.book,l.pro_name,l.keep_no,l.operate_status,
      i.id invoice_id,i.invoice_date,i.seller_name,i.invoice_type,i.total_cents invoice_total_cents
    FROM yishui_invoice_line l JOIN invoice i ON i.invoice_no=l.inv_no
    WHERE ${w.sql}`;
  const rows = all(`${select} ORDER BY i.invoice_date ASC,l.id ASC LIMIT ?`, [...w.args, limit]).map(mapRow);
  const total = all(`SELECT COUNT(*) c FROM yishui_invoice_line l
    JOIN invoice i ON i.invoice_no=l.inv_no WHERE ${w.sql}`, w.args)[0].c;
  return { rows, total };
}

/** 待验收清单：一行一条，金额为该明细行金额。 */
function pending(opt = {}) {
  const q = queryPending(opt);
  const byBook = {};
  for (const r of q.rows) {
    const k = r.book || 'unknown';
    byBook[k] = byBook[k] || { book: k, bookLabel: r.bookLabel, count: 0, totalCents: 0 };
    byBook[k].count += 1;
    byBook[k].totalCents += Number(r.totalCents || 0);
  }
  return {
    version: VERSION,
    total: q.total,
    shown: q.rows.length,
    pendingStatus: PENDING_STATUS,
    pendingStatusLabel: labels.yishui(PENDING_STATUS),
    byBook: Object.values(byBook).sort((a, b) => b.count - a.count),
    items: q.rows,
    note: '口径：易税状态为「已提交待验收」的明细行；同票多行分别显示、分别验收。' +
      '本地状态来自上次同步，刚在易税操作过请先同步。',
  };
}

function resolveSelection(opt = {}) {
  if (opt.all === true) {
    if (!opt.book) throw err('PARAM_INVALID', '全部验收必须指定账簿（book）');
    return pending({ book: opt.book, limit: opt.limit || 200 }).items;
  }
  const lineIds = [...new Set((Array.isArray(opt.lineIds) ? opt.lineIds : [])
    .map(s => String(s).trim()).filter(Boolean))];
  const nos = [...new Set((Array.isArray(opt.invNos) ? opt.invNos : [])
    .map(s => String(s).trim()).filter(Boolean))];
  if (!lineIds.length && !nos.length) {
    throw err('PARAM_INVALID', '请至少选择 1 行待验收明细；空选择不会自动扩大为全部验收');
  }
  // 当前选择必然来自已加载清单；1000 为页面允许的最大批量。
  const candidates = pending({ book: opt.book || null, limit: 1000 }).items;
  if (lineIds.length) {
    const byId = new Map(candidates.filter(x => x.sourceInvoiceId).map(x => [String(x.sourceInvoiceId), x]));
    const missing = lineIds.filter(id => !byId.has(id));
    if (missing.length) {
      throw err('NOT_FOUND', `所选明细已不在当前待验收范围：${missing.slice(0, 5).join('、')}；请刷新清单`);
    }
    return lineIds.map(id => byId.get(id));
  }
  const selected = [];
  for (const no of nos) {
    const hits = candidates.filter(x => x.invoiceNo === no);
    if (!hits.length) throw err('NOT_FOUND', `票号 ${no} 不在当前待验收清单，请刷新后核对`);
    if (hits.length > 1) {
      throw err('PARAM_INVALID', `票号 ${no} 有 ${hits.length} 行待验收明细，必须按行选择（lineIds），不能整票默认验收`);
    }
    selected.push(hits[0]);
  }
  return selected;
}

function runJson(targets, timeout = 300000) {
  const dir = path.join(SNAPSHOT, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `accept-targets-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(targets), 'utf8');
  let stdout;
  try {
    try {
      stdout = execFileSync(process.execPath, [ACCEPT_TOOL, `--targets=@${file}`], {
        timeout, encoding: 'utf8', cwd: APP_ROOT, maxBuffer: 8 * 1024 * 1024,
      });
    } catch (e) {
      stdout = (e && (e.stdout || '')) || '';
      if (!String(stdout).trim()) {
        throw err('YISHUI_ACCEPT_FAILED', '调易税验收没跑起来：' + String(e.message || e).slice(0, 300));
      }
    }
    const line = String(stdout).trim().split('\n').filter(Boolean).pop();
    try { return JSON.parse(line); }
    catch (e) { throw err('YISHUI_ACCEPT_FAILED', '验收脚本没返回可解析结果：' + String(stdout).slice(-300)); }
  } finally {
    try { fs.rmSync(file, { force: true }); } catch (e) { /* 临时文件清理失败不影响已回读结果 */ }
  }
}

/** 默认 dry-run；apply=true 才调用易税。 */
function run(opt = {}) {
  const apply = opt.apply === true;
  const operator = opt.operator || 'web';
  const selected = resolveSelection(opt);
  const invNos = [...new Set(selected.map(x => x.invoiceNo))];
  const lineIds = selected.map(x => x.sourceInvoiceId).filter(Boolean);
  if (!selected.length) {
    return {
      ok: true, apply, all: opt.all === true, book: opt.book || null, version: VERSION,
      requested: 0, invNos: [], lineIds: [], items: [],
      accepted: [], skipped: [], failed: [], unchanged: true,
      message: '当前账簿没有「已提交待验收」的明细行，不用验收',
    };
  }

  const preview = {
    ok: true, apply, all: opt.all === true, book: opt.book || null,
    version: VERSION, requested: selected.length, invNos, lineIds,
    items: selected.map(x => ({ lineId: x.id, sourceInvoiceId: x.sourceInvoiceId,
      invNo: x.invoiceNo, totalCents: x.totalCents, status: x.ysStatus })),
    unknown: [],
    message: apply ? null : `预演：将验收 ${selected.length} 行「已提交待验收」明细（涉及 ${invNos.length} 张票）`,
  };
  if (!apply) return preview;

  const targets = selected.map(x => ({ invNo: x.invoiceNo, invoiceId: x.sourceInvoiceId || null }));
  const r = runJson(targets);
  if (r && r.ok !== true && r.error) throw err('YISHUI_ACCEPT_FAILED', r.error);

  const accepted = Array.isArray(r.accepted) ? r.accepted : [];
  const skipped = Array.isArray(r.skipped) ? r.skipped : [];
  const failed = Array.isArray(r.failed) ? [...r.failed] : [];
  const ts = now();
  let localUpdated = 0;
  const bySource = new Map(selected.filter(x => x.sourceInvoiceId).map(x => [String(x.sourceInvoiceId), x]));
  const byNo = new Map(selected.map(x => [x.invoiceNo, x]));

  tx(() => {
    for (const a of accepted) {
      const sourceId = a.invoiceId == null ? '' : String(a.invoiceId);
      const item = bySource.get(sourceId) || byNo.get(String(a.invNo || ''));
      if (!item) {
        failed.push({ invoiceId: sourceId || null, invNo: a.invNo || null, reason: '易税已验收，但本地找不到原选择行，请同步核对' });
        continue;
      }
      // 旧行首次取得源端 ID 时同时认领；有 ID 行只更新自身，绝不整票更新。
      const c = runSql(`UPDATE yishui_invoice_line
        SET operate_status='15',source_invoice_id=CASE WHEN IFNULL(source_invoice_id,'')='' THEN ? ELSE source_invoice_id END,
            fetched_at=? WHERE id=? AND operate_status='10'`, [sourceId || null, ts, item.id]);
      localUpdated += Number(c && c.changes || 0);
    }
    audit.logOperation({
      operationType: 'yishui_accept', objectType: 'invoice_line',
      objectId: selected.map(x => String(x.id)).slice(0, 100).join(','),
      before: { items: preview.items },
      after: { accepted: accepted.length, skipped: skipped.length, failed: failed.length, localUpdated },
      operator,
    });
  });

  // 跳过原因必须露出来：全是「数据重复」时界面只写「跳过 67 行」会看不出是易税判重拒的。
  const reasons = {};
  for (const s of skipped) {
    const k = String(s.reason || '未知').slice(0, 60);
    reasons[k] = (reasons[k] || 0) + 1;
  }
  const reasonText = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 2)
    .map(([k, v]) => (v > 1 ? `${k} ×${v}` : k)).join('、');
  const skipText = skipped.length ? `，跳过 ${skipped.length} 行${reasonText ? `（${reasonText}）` : ''}` : '';

  return {
    ok: failed.length === 0,
    apply: true, version: VERSION, requested: selected.length,
    acceptedCount: accepted.length, accepted, skipped, failed, localUpdated, acceptedAt: ts,
    message: failed.length
      ? `验收完成：成功 ${accepted.length} 行${skipText}，失败 ${failed.length} 行；本地更新 ${localUpdated} 行`
      : `验收完成：${accepted.length} 行变「已验收待认证」${skipText}；本地更新 ${localUpdated} 行`,
  };
}

module.exports = { VERSION, PENDING_STATUS, pending, run };
