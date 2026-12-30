'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * OA 附件自动入池（2026-11-04，rule_version = pool-upload-v1）
 *
 * 用户口径（第 1 条）：
 *   「易税中存在 OA 流程有发票附件的，但是易税判定未入池，这种应该直接用附件去上传易税，
 *     不用再等我判定。」
 *
 * 判定条件（全部满足才进清单）：
 *   1) 本地已有这张票（invoice 表），且采集状态不是 collected
 *   2) 有本地文件（invoice_file.file_path 真实存在）—— 用 OA 附件原件，不重新下载
 *   3) 挂了 OA 单据（否则不知道票归哪张单，也不该由工作台代传）
 *   4) 还没被确认过在池（pool_upload_status 不是 ok / in_pool）
 *
 * 处理分两种，靠「易税待采集池」区分（GET /invoice/invoice/list/needcollect）：
 *   a) 池里已有这张票（operateStatus=01 已保存未采集）→ 不上传，记 in_pool，
 *      下一步是去易税把票采集到项目（要选项目/单据编号，工作台不代做）
 *   b) 池里没有 → 用附件上传（OCR + saveAll 入池），成功记 ok
 *
 * 为什么原来先查池、现在默认不查（2026-11-24）：
 *   待采集池接口一次回全量 5.8 万行、实测 13 秒，且不认分页与票号过滤。旧实现为了让
 *   「已在池的票不重复上传」每轮都付这 13 秒；但易税对已保存的票会回「已经被…保存」，
 *   工作台照此记 in_pool，结果一样，单张只多 1.6 秒。因此默认直接上传，
 *   只有显式 useIndex（CLI --use-index）才走全量池判定。
 *
 * 失败留痕：pool_upload_status='failed' + 原因；当日不再重试，次日再试。
 */
const fs = require('../support/fs');
const path = require('node:path');
const { execFile } = require('../support/deny').child_process;
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const { all, get, run: runSql, tx } = require('../support/db');
const { now } = require('../support/date');
const { todayLocal } = require('../support/libDate');
const audit = require('../repositories/auditRepo');
const ysapi = require('../support/deny').denyModule('fetchers/ysapi.js');

const { APP_ROOT, SNAPSHOT, V21_TOOLS } = require('../support/paths');
const UPLOAD_SCRIPT = path.join(V21_TOOLS, 'yishui_upload.mjs');
const LOG_FILE = path.join(SNAPSHOT, 'logs', 'pool-upload.log');
const VERSION = 'pool-upload-v1';
const INDEX_TTL_MS = 30 * 60 * 1000;

function todayStr() {
  // 统一走 lib/date：原实现用 toISOString（UTC），早上 8 点前会把「今天」算成昨天
  return todayLocal();
}

/* ---------------- 易税待采集池索引（缓存） ---------------- */

let POOL_IDX = null;   // { at:number, numbers:Set<string>, ids:Map<string,string>, total:number, error:string|null }

/**
 * 拉一次易税待采集池（已保存、未采集到项目的票）
 * 接口不支持按票号过滤、也不认分页，一次回全量（实测 5.8 万行 / 18 秒），因此缓存。
 */
async function poolIndex(opt = {}) {
  const fresh = POOL_IDX && (Date.now() - POOL_IDX.at < (opt.ttl || INDEX_TTL_MS));
  if (fresh && !opt.force) return POOL_IDX;
  const t0 = Date.now();
  try {
    const j = await ysapi.ysGetWithBody('/invoice/invoice/list/needcollect',
      { params: { pageNum: 1, pageSize: 20 } }, 60000);
    const rows = j.rows || [];
    const numbers = new Set();
    const ids = new Map();
    for (const r of rows) {
      const no = String(r.invoiceNumber || '').trim();
      if (!no) continue;
      numbers.add(no);
      if (r.invoiceId != null) ids.set(no, String(r.invoiceId));
    }
    POOL_IDX = { at: Date.now(), numbers, ids, total: rows.length, elapsedMs: Date.now() - t0, error: null };
  } catch (e) {
    POOL_IDX = Object.assign(POOL_IDX || { numbers: new Set(), ids: new Map(), total: 0, at: 0 },
      { error: e.message, elapsedMs: Date.now() - t0 });
  }
  return POOL_IDX;
}

/**
 * 让池索引缓存立即失效
 *
 * 调用场景：刚在易税新建/上传了票（形式发票手工录入、附件上传入池），池索引是 30 分钟
 * 进程缓存，不失效的话紧接着的采集会拿旧缓存当结论，报「待采集池也没有」。
 * 2026-11-10 实测：同一单连录两张形式发票，第二张采集就被这份旧缓存跳过。
 */
function invalidatePoolIndex() {
  POOL_IDX = null;
  return true;
}

/* ---------------- 待入池清单 ---------------- */

/**
 * @param {object} opt { book, limit, includeFailed }
 */
function listPending(opt = {}) {
  const where = [
    "i.collection_status <> 'collected'",
    "IFNULL(i.source_type,'') <> 'manual'",
    "IFNULL(i.invoice_type,'') <> 'T0'",
    `EXISTS (SELECT 1 FROM invoice_file f WHERE f.invoice_id=i.id)`,
    `EXISTS (SELECT 1 FROM oa_invoice_relation r WHERE r.invoice_id=i.id)`,
    // 易税明细里已有（已采集到项目）→ 不是未入池
    `NOT EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no)`,
    `NOT EXISTS (SELECT 1 FROM yishui_invoice y WHERE y.invoice_no=i.invoice_no)`,
    // 已确认在易税池 → 不再传
    `IFNULL(i.pool_upload_status,'') NOT IN ('ok','in_pool')`,
  ];
  const args = [];
  if (opt.book) {
    where.push(`EXISTS (SELECT 1 FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
      WHERE r.invoice_id=i.id AND d.project=?)`);
    args.push(opt.book);
  }
  if (!opt.includeFailed) {
    where.push(`NOT (IFNULL(i.pool_upload_status,'')='failed' AND substr(IFNULL(i.pool_upload_at,''),1,10)=?)`);
    args.push(todayStr());
  }

  const rows = all(`SELECT i.id, i.invoice_no, i.invoice_code, i.invoice_type, i.invoice_date,
      i.seller_name, i.total_cents, i.tax_cents, i.collection_status,
      i.pool_upload_status, i.pool_upload_at, i.pool_upload_error,
      (SELECT f.file_path FROM invoice_file f WHERE f.invoice_id=i.id
         ORDER BY CASE WHEN f.source='oa_attachment' THEN 0 ELSE 1 END, f.id LIMIT 1) file_path,
      (SELECT d.doc_no FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
         WHERE r.invoice_id=i.id ORDER BY d.id LIMIT 1) doc_no,
      (SELECT d.id FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
         WHERE r.invoice_id=i.id ORDER BY d.id LIMIT 1) oa_id,
      (SELECT d.project FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
         WHERE r.invoice_id=i.id ORDER BY d.id LIMIT 1) project
    FROM invoice i WHERE ${where.join(' AND ')}
    ORDER BY i.invoice_date DESC, i.id DESC
    LIMIT ?`, [...args, Math.min(500, Math.max(1, Number(opt.limit) || 100))]);

  return rows.map(r => {
    const exists = r.file_path && fs.existsSync(r.file_path);
    return {
      ...r,
      fileExists: !!exists,
      ready: !!exists,
      fileName: r.file_path ? path.basename(r.file_path) : null,
    };
  });
}

/** 统计（KPI/页面提示用，不跑上传、不查易税） */
function stats(opt = {}) {
  const items = listPending({ ...opt, limit: 500 });
  const failedToday = get(`SELECT COUNT(*) c FROM invoice
    WHERE pool_upload_status='failed' AND substr(IFNULL(pool_upload_at,''),1,10)=?`, [todayStr()]).c;
  const inPool = get(`SELECT COUNT(*) c FROM invoice WHERE pool_upload_status='in_pool'`).c;
  return {
    pending: items.length,
    ready: items.filter(x => x.ready).length,
    missingFile: items.filter(x => !x.ready).length,
    failedToday,
    inPool,
    taxCents: items.reduce((s, x) => s + Number(x.tax_cents || 0), 0),
    note: '在池未采集 = 易税已保存(01)、还没采集到项目；工作台不代采集，需在易税选项目/单据编号',
  };
}

/* ---------------- 上传 / 标记 ---------------- */

/** 上传单张：返回 {ok, saved, duplicated, inPool, invoices, error}
 *
 * 2026-11-24：execFileSync → 异步 execFile。同步版在子进程跑完前把整个事件循环钉住，
 * 批量 20 张就是 30 秒内所有 HTTP 请求排队（界面假死）；改异步后仍逐张串行，但服务可响应。
 * 参数（timeout / maxBuffer / encoding）与输出解析逻辑一字未改。
 */
async function uploadOne(filePath) {
  let stdout;
  try {
    const r = await execFileAsync(process.execPath, [UPLOAD_SCRIPT, `--file=${filePath}`], {
      timeout: 150000, encoding: 'utf8', cwd: APP_ROOT, maxBuffer: 8 * 1024 * 1024,
    });
    stdout = r.stdout;
  } catch (e) {
    const detail = String((e.stdout || e.stderr || e.message || '')).trim().slice(-400);
    return { ok: false, error: detail || '上传脚本失败' };
  }
  const line = String(stdout).trim().split('\n').filter(Boolean).pop() || '';
  try {
    const res = JSON.parse(line);
    if (res.ok !== true) return { ok: false, error: res.error || '易税返回失败' };
    return {
      ok: true, saved: !!res.saved, duplicated: !!res.duplicated,
      inPool: res.inPool === true || !!res.saved || !!res.duplicated,
      invoices: res.invoices || [],
    };
  } catch (e) {
    return { ok: false, error: '无法解析上传结果：' + line.slice(0, 200) };
  }
}

function markInPool(inv, res, yishuiId) {
  const ts = now();
  // saved=工作台刚传上去的(ok) / duplicated 或池索引命中=本来就在池(in_pool)
  const status = res && res.saved ? 'ok' : 'in_pool';
  runSql(`UPDATE invoice SET pool_upload_status=?, pool_upload_at=?, pool_upload_error=?, updated_at=?
    WHERE id=?`,
    [status, ts, res && res.saved ? null : '易税池中已有此票（已保存未采集），下一步在易税采集到项目',
      ts, inv.id]);
  const id = yishuiId || ((res && res.invoices && res.invoices[0] && res.invoices[0].ysId) || null);
  if (id) runSql('UPDATE invoice SET yishui_id=IFNULL(yishui_id,?) WHERE id=?', [String(id), inv.id]);
}

function markFailed(inv, msg) {
  const ts = now();
  runSql(`UPDATE invoice SET pool_upload_status='failed', pool_upload_at=?, pool_upload_error=?, updated_at=?
    WHERE id=?`, [ts, String(msg).slice(0, 500), ts, inv.id]);
}

/**
 * 执行自动入池（异步：要先查一次易税池）
 * @param {object} opt {apply, limit, book, retryFailed, operator, forceIndex}
 */
async function run(opt = {}) {
  const apply = opt.apply === true;
  const items = listPending({ book: opt.book, limit: opt.limit || 100, includeFailed: opt.retryFailed });
  const ready = items.filter(x => x.ready);
  const result = {
    apply, version: VERSION, pending: items.length, ready: ready.length,
    missingFile: items.length - ready.length,
    inPoolAlready: 0, attempted: 0, ok: 0, failed: 0, saved: 0, alreadyInPool: 0,
    poolIndex: null, items: [],
  };

  // 2026-11-24 性能：默认**不查**易税待采集池。needcollect 一次回全量 5.8 万行、实测 13 秒，
  // 且忽略 pageNum/pageSize 与 invoiceNumber 过滤，没法只查要用的几张。
  // 而 saveAllCacheImgReturnIds 对已保存的票会回 data.haveError + errMsg「已经被…保存」，
  // duplicated 判定同样能确认在池，单张只多花约 1.6 秒 —— 不值得为「是否在池」付 13 秒。
  // opt.useIndex=true 时仍走旧路径（候选多且多数已在池时更省）。
  const idx = opt.useIndex === true ? await poolIndex({ force: !!opt.forceIndex }) : null;
  result.poolIndex = idx
    ? {
      total: idx.total, elapsedMs: idx.elapsedMs, error: idx.error || null,
      cachedAt: idx.at ? new Date(idx.at).toISOString() : null,
    }
    : { skipped: true, note: '未查池（直接上传，用易税返回的重复标记判定在池）' };
  if (idx && idx.error) {
    result.message = '易税待采集池不可读（' + idx.error + '），本次不判定、不上传';
    return result;
  }

  const needUpload = [];
  for (const inv of ready) {
    if (idx && idx.numbers.has(inv.invoice_no)) {
      result.inPoolAlready++;
      if (apply) tx(() => markInPool(inv, null, idx.ids.get(inv.invoice_no)));
      result.items.push({ invoiceNo: inv.invoice_no, docNo: inv.doc_no, ok: true, alreadyInPool: true, action: apply ? '标记为在池' : '在池（预演）' });
    } else {
      needUpload.push(inv);
    }
  }

  if (!apply) {
    result.preview = needUpload.slice(0, 30).map(x => ({
      invoiceNo: x.invoice_no, docNo: x.doc_no, totalCents: x.total_cents, file: x.fileName,
    }));
    result.message = '预演：' + (idx ? result.inPoolAlready + ' 张易税池里已有（只标记），' : '未查池，') +
      needUpload.length + ' 张需要上传';
    return result;
  }

  const runId = audit.startRun({ sourceSystem: 'yishui', fetchType: 'pool_upload' });
  for (const inv of needUpload) {
    result.attempted++;
    const r = await uploadOne(inv.file_path);
    if (r.ok && r.inPool) {
      tx(() => markInPool(inv, r));
      result.ok++;
      if (r.saved) result.saved++; else result.alreadyInPool++;
      result.items.push({ invoiceNo: inv.invoice_no, docNo: inv.doc_no, ok: true, saved: !!r.saved });
    } else if (r.ok) {
      markFailed(inv, '易税已识别但未保存入池（限频或待在易税确认）');
      result.failed++;
      result.items.push({ invoiceNo: inv.invoice_no, docNo: inv.doc_no, ok: false, error: 'not_saved' });
    } else {
      markFailed(inv, r.error);
      result.failed++;
      result.items.push({ invoiceNo: inv.invoice_no, docNo: inv.doc_no, ok: false, error: r.error });
    }
  }

  if (result.ok) invalidatePoolIndex();   // 刚传进去的票已在池里，旧索引不能再用于「在池」判定

  if (runId) {
    audit.finishRun(runId, {
      status: result.failed && !result.ok ? 'failed' : 'ok',
      total: result.attempted, inserted: result.ok, updated: result.inPoolAlready,
      failed: result.failed,
      error: result.failed ? JSON.stringify(result.items.filter(x => !x.ok).slice(0, 5)) : null,
    });
  }
  audit.logOperation({
    operationType: 'pool_upload', objectType: 'invoice', objectId: 'batch',
    before: null,
    after: { inPoolAlready: result.inPoolAlready, attempted: result.attempted, ok: result.ok, failed: result.failed },
    operator: opt.operator || 'auto',
  });
  return result;
}

/**
 * 后台入池：同步按钮不该为十几张票等几分钟。
 * 起子进程跑 CLI，立即返回；同一时刻只允许一个。
 */
let bgRunning = false;
let bgLast = null;

function startBackground({ limit = 20, book = null } = {}) {
  if (bgRunning) return { started: false, running: true, since: bgLast && bgLast.at };
  const args = [path.join(V21_TOOLS, 'upload_pool.js'), '--apply', `--limit=${limit}`];
  if (book) args.push(`--book=${book}`);
  const out = fs.openSync(LOG_FILE, 'a');
  const child = require('../support/deny').child_process.spawn(process.execPath, args, {
    cwd: APP_ROOT, stdio: ['ignore', out, out], windowsHide: true,
  });
  bgRunning = true;
  bgLast = { at: now(), pid: child.pid };
  const done = () => { bgRunning = false; bgLast = Object.assign(bgLast || {}, { finishedAt: now() }); };
  child.on('exit', done);
  child.on('error', done);
  child.unref();
  return { started: true, pid: child.pid, log: path.relative(APP_ROOT, LOG_FILE) };
}

module.exports = {
  listPending, stats, poolIndex, invalidatePoolIndex, run, startBackground, VERSION, LOG_FILE,
};
