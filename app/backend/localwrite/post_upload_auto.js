'use strict';
/**
 * 上传即刻链路（2026-12-08 用户口径）
 *
 * 用户原话：「OA 流程批完，抓到对应的发票后，直接在易税中进行采集、计算抵扣额，提交是下一步」
 * —— 上传是票进易税池的唯一入口，所以采集/算抵扣额的最佳触发点就在这里，
 *    而不是等下轮同步、更不是等生成凭证预检。
 *
 * 一次 run 串三步（后者不依赖前者成功，能做的都做）：
 *   ① collect   —— 经网关 yishui:collect 把票采到项目。proId 由调用方按「单据 project / 凭证 book」
 *                  经 books.json 给定，**不按票面销方或标题猜**（串项是历史事故）。
 *   ② ingest    —— 只读查易税拿这张票的明细行，按同步同一套 upsertYishuiLines 落库。
 *                  直接复用 syncDaily._internals，不复制落库逻辑，口径零漂移。
 *                  （为什么必须做：deduction_auto 的候选读的是 yishui_invoice_line，
 *                    刚上传的票本地还没有明细行，不落库就算不出抵扣额。）
 *   ③ deduction —— 只对本次票算抵扣额。抵扣额仍只认易税结果（R-01 不变），易税不给就照旧报缺。
 *
 * 调度：
 *   wake(ids) 在关联事务提交后执行，recover() 捡起中断任务。旧库使用 kick()。
 *   kick() 不 await —— 易税写有 ≥4000ms 节流，单票全链路约 8~10 秒，
 *                     不能让 HTTP 请求挂几十秒（前端会以为卡死）。
 *   run()  可 await —— 同步/脚本内上传用。子进程退出前必须跑完，否则任务随进程消失。
 * 互斥：模块级串行链，两次上传不会并发抢易税节流租约。
 */

const { withWriteTx, logOperation, cfg } = require('./_core');
const rt = require('../gateway/runtime');
const dbm = require('../repo/db');
const tasks = require('./upload_tasks');

const VERSION = 'post-upload-auto-v1';

let chain = Promise.resolve();
const pending = new Map();      // `proId|deptId` → { meta, nos:Set }：同项目的票合并成一批
let flushScheduled = false;
let errorGroups = 0;           // 上次 drain 后出错的批次数，不留存票号或异常原文
let oneRoundImpl = oneRound;    // 测试可替换（不碰外部）

async function performUploadStep(job) {
  const c = cfg();
  const db = dbm.open(c);
  try {
    if (!tasks.validTarget(db, job, c)) return { review: '票面、关联或目标项目已变化，请核对' };
  } finally { db.close(); }
  const opt = {
    invNos: [job.inv_no], proId: job.pro_id, deptId: job.dept_id || null,
    operator: job.operator, invoiceId: job.invoice_id,
  };
  switch (job.step) {
    case 'collect': {
      const out = await require('./collect_auto').run(opt);
      const result = out.items.length === 1 && out.items[0].result;
      if (result === 'collected' || result === 'already-collected') return;
      if (['probe-failed', 'not-in-pool', 'no-ys-id'].includes(result)) return { retry: '易税尚未返回可采集的票' };
      return { review: '采集未核实，请核对归属、开关和网关记录' };
    }
    case 'details': {
      const out = await ingestLines(opt.invNos, opt.proId);
      if (!out.lines) return { retry: '目标项目尚未查到明细' };
      return;
    }
    case 'parties': {
      const out = await require('./invoice_parties').fillByNos(opt.invNos, opt);
      if (out.failed || out.missing) return { retry: '购销方信息未能核实' };
      return;
    }
    case 'deduction': {
      const out = await require('./deduction_auto').run(opt);
      if (out.failed || out.blocked || out.verified !== out.candidates) return { review: '抵扣额未核实，请核对网关记录' };
      return;
    }
    case 'recalc': {
      const docIds = docIdsOf(opt.invNos);
      if (docIds.length) require('./sync').recalc({ docIds, apply: true });
      return;
    }
    default: return { review: '未识别的步骤' };
  }
}

async function processSaved(ids) {
  const empty = { fixed: 0, remaining: 0, review: 0 };
  if (rt.inTestRunner()) return { ...empty, skipped: true };
  const counts = withWriteTx(db => tasks.installed(db) && tasks.summary(db));
  if (!counts || counts.remaining === counts.review) return { ...empty, ...(counts || {}) };
  try { rt.ensureLocal(cfg()); } catch (_) { /* 下方统一报告，保留任务 */ }
  if (!rt.isLive()) return { fixed: 0, ...counts, error: '网关未启用，保留上传任务' };
  return tasks.processTasks({ tx: withWriteTx, perform: performUploadStep, ids });
}

// 与兼容队列共用串行链，子进程 drain 能观察到提交之后追加的工作。
function wake(ids) {
  const job = chain.then(() => processSaved(ids));
  chain = job.then(out => { if (out.incomplete || out.error) errorGroups++; }, () => { errorGroups++; });
  return job;
}

function recover() { return wake(); }

/** 入队执行，返回本轮结果（同步/脚本内上传用，可 await） */
function run(opt = {}) {
  const job = chain.then(() => oneRound(opt));
  chain = job.then(() => null, () => null);   // 单次失败不阻断后续排队任务
  return job;
}

/**
 * 上传接口用：只入队，立即返回（失败只进审计，不回滚上传）。
 * 同项目（proId+deptId）的票合并成一批——附件抓取一次可能连着上传十几个文件，
 * 逐个跑会排十几轮易税往返；合并后按项目串行，既省节流额度也不会串项。
 */
function kick(opt = {}) {
  const invNos = (opt.invNos || []).map(String).filter(Boolean);
  if (!invNos.length) return { queued: false, reason: '没有可处理的票号' };
  if (rt.inTestRunner()) return { queued: false, reason: '测试进程不做外部写（NODE_TEST_CONTEXT）' };
  const merged = schedule({ proId: opt.proId, deptId: opt.deptId, proName: opt.proName, operator: opt.operator }, invNos);
  if (!merged) {
    return {
      queued: true, invNos,
      note: '已排队：采集 → 抓明细 → 算抵扣额（易税写 ≥4 秒/票，单票约 8~10 秒；完成后刷新发票页可见）',
    };
  }
  return { queued: true, invNos, merged: true, note: '已并入正在等待的那一批（同项目合并提交，避免反复触发易税节流）' };
}

/** 入队（同项目合并）；返回是否并入了正在等待的那一批 */
function schedule(meta, invNos) {
  const key = `${meta.proId || ''}|${meta.deptId || ''}`;
  let g = pending.get(key);
  if (!g) {
    g = { meta, nos: new Set() };
    pending.set(key, g);
  }
  for (const n of invNos) g.nos.add(n);
  if (flushScheduled) return true;
  flushScheduled = true;
  chain = chain.then(flush).catch(() => { errorGroups++; });
  return false;
}

/**
 * 等待队列里所有已入队的批次跑完（2026-12-22）。
 * 为什么必须有：kick 只入队不 await；收尾链（post_sync）是独立子进程，runTail 返回后进程就退出，
 * 不等队列 = 刚上传票的「采集 → 明细 → 补销方 → 抵扣」随进程消失。
 * ERP-ID0063 即此因：附件抓取上传建票后 seller_name 一直空，列表对方单位只能回落标题「未确定」。
 * 调用方：post_sync.runTail 在附件抓取之后 await 本函数（常驻服务进程里的 kick 不受影响，照旧异步）。
 */
async function drain() {
  let rounds = 0;
  let drained = false;
  for (;;) {
    const cur = chain;
    await cur;                       // chain 每节都吞错，只会 resolve
    drained = cur === chain && !flushScheduled && pending.size === 0;
    if (drained) break;
    if (++rounds > 1000) break;      // 防御：极端情况下持续入队不空转
  }
  const result = { drained, rounds };
  if (errorGroups) result.errorGroups = errorGroups;
  errorGroups = 0;
  return result;
}

/** 把等待中的各项目批次依次跑完 */
async function flush() {
  flushScheduled = false;
  const groups = [...pending.values()];
  pending.clear();
  for (const g of groups) {
    try {
      const out = await oneRoundImpl({ ...g.meta, invNos: [...g.nos] });
      if (out && out.errors && out.errors.length) errorGroups++;
    } catch (_) {
      // 已从 pending 取出所有项目。一组异常不能跳过后面的项目，也不能盲目重发。
      errorGroups++;
    }
  }
}

async function oneRound(opt = {}) {
  const invNos = [...new Set((opt.invNos || []).map(String).filter(Boolean))];
  const operator = opt.operator || 'upload';
  const out = { version: VERSION, invNos, collect: null, ingest: null, parties: null, deduction: null, errors: [], note: null };
  if (!invNos.length) { out.note = '没有可处理的票号'; return out; }
  // 测试进程（NODE_TEST_CONTEXT）：不做任何外部访问、不写库——保持"测试零写入"底线
  if (rt.inTestRunner()) { out.note = '测试进程不做外部写（NODE_TEST_CONTEXT），自动链路已跳过'; return out; }

  // ① 采集到项目
  try {
    out.collect = await require('./collect_auto').run({
      invNos, proId: opt.proId, deptId: opt.deptId, proName: opt.proName, operator,
    });
    const notYet = (out.collect.items || []).filter(i => i.result === 'not-in-pool' || i.result === 'no-ys-id');
    if (notYet.length) out.errors.push(`${notYet.length} 张易税还查不到（入池/OCR 未完成），留给下轮同步`);
    if (out.collect.failed) out.errors.push(`${out.collect.failed} 张采集未能核实成功，请核对项目归属与网关结果`);
    const refused = (out.collect.items || []).filter(i => i.result === 'skipped');
    if (refused.length) out.errors.push(`${refused.length} 张未采集：${refused[0].reason}`);
  } catch (e) {
    out.errors.push(`采集失败：${String(e.message || e).slice(0, 200)}`);
  }

  // ② 明细行回抓落库（只读易税；失败不影响 ③ 对已有行的票继续算）
  try {
    out.ingest = await ingestLines(invNos, opt.proId);
  } catch (e) {
    out.errors.push(`明细行回抓失败：${String(e.message || e).slice(0, 200)}`);
  }

  // ②' 补票面购销方：易税 OCR 只回购方名称，销方与税号恒空（2.1 同款问题）。
  //     易税发票库有 salesTaxName/salesTaxNo/purchaserTax，只读回读补空列，已有值不覆盖。
  try {
    out.parties = await require('./invoice_parties').fillByNos(invNos, { operator, proId: opt.proId });
  } catch (e) {
    out.errors.push(`补购销方失败：${String(e.message || e).slice(0, 200)}`);
  }

  // ③ 算抵扣额
  try {
    out.deduction = await require('./deduction_auto').run({ invNos, operator, proId: opt.proId });
  } catch (e) {
    out.errors.push(`算抵扣额失败：${String(e.message || e).slice(0, 200)}`);
  }

  // ④ 状态重算：采集/抵扣额回写后单据环节链要跟着走，否则页面还停在「待采集到项目」
  try {
    const docIds = docIdsOf(invNos);
    if (docIds.length) {
      const r = require('./sync').recalc({ docIds, apply: true });
      out.recalc = { docs: r.docs, changed: r.changed };
    }
  } catch (e) {
    out.errors.push(`状态重算失败：${String(e.message || e).slice(0, 200)}（可稍后点「重新核对」）`);
  }

  out.note = buildNote(out);
  // 审计只在真有动作时写：三项都空跑（易税查不到票 / 全跳过）不算一轮动作，不留痕
  const did = (out.collect && out.collect.tried > 0)
    || (out.ingest && out.ingest.lines > 0)
    || (out.deduction && out.deduction.tried > 0)
    // 2026-12-21：有错也要留痕——否则「三步全失败」did=false 静默丢链（1050 即如此，无从追查）
    || (out.errors && out.errors.length > 0);
  if (did) {
    try {
      withWriteTx(db => logOperation(db, {
        operationType: 'invoice_post_upload_auto', objectType: 'invoice', objectId: invNos.join(','),
        before: null, after: out, operator,
      }));
    } catch (e) { /* 审计失败不掩盖业务结果 */ }
  }
  return out;
}

/**
 * 只读查易税，把本次票的明细行按同步同一套 upsert 落库。
 * 与同步的唯一差别是「只取这几张票」，字段口径完全一致（金额单位：分）。
 */
async function ingestLines(invNos, onlyProject) {
  if (!invNos.length) return { lines: 0 };
  const c = cfg();
  const { rowsByInvoiceNo } = require('../gateway/adapters/yishui_real');

  // proId → { book, inScope }：与 runYishui 的白名单守卫同口径（白名单外项目不落库）
  const proToBook = new Map();
  for (const b of ((c.books && c.books.books) || [])) {
    const y = b.yishui || {};
    if (y.proId) proToBook.set(String(y.proId), { book: b.key, inScope: !!b.inScope });
  }

  const lines = [];
  const notes = [];
  for (const no of invNos) {
    let rows = [];
    try { rows = await rowsByInvoiceNo(no); } catch (e) {
      notes.push(`${no} 查询失败：${String(e.message || e).slice(0, 80)}`);
      continue;
    }
    if (!rows.length) { notes.push(`${no} 易税无行（未入池）`); continue; }
    for (const r of rows) {
      const pid = r.proId == null ? '' : String(r.proId);
      if (String(r.invNo ?? '') !== String(no) || (onlyProject && pid !== String(onlyProject))) continue;
      const m = proToBook.get(pid);
      if (!m || !m.inScope) { notes.push(`${no} 项目 ${pid || '空'} 不在白名单，未落库`); continue; }
      lines.push({
        invoiceId: r.ysInvoiceId, invNo: r.invNo, proId: pid, proName: r.proName,
        keepNo: r.keepNo, book: m.book, bookPeriod: r.bookPeriod, bookNo: r.bookNo,
        amountTax: r.totalCents, noTax: r.noTaxCents, tax: r.taxCents, deduction: r.deductionCents,
        operateStatus: r.operateStatus, billingDate: r.billingDate, seller: r.seller,
        commodity: null, invType: r.invType,
      });
    }
  }
  if (!lines.length) return { lines: 0, notes: notes.slice(0, 8) };

  const { upsertYishuiLines } = require('./syncDaily')._internals;
  const r = withWriteTx(db => upsertYishuiLines(db, lines));
  return { lines: lines.length, ...r, notes: notes.slice(0, 8) };
}

/** 这批票挂到了哪些 OA 单据（只用于收尾重算，查不到就跳过） */
function docIdsOf(invNos) {
  if (!invNos.length) return [];
  const c = cfg();
  const db = dbm.open(c);
  try {
    const ph = invNos.map(() => '?').join(',');
    return db.prepare(`SELECT DISTINCT r.oa_id AS id FROM oa_invoice_relation r
        JOIN invoice i ON i.id = r.invoice_id
       WHERE i.invoice_no IN (${ph})`).all(...invNos)
      .map(r => Number(r.id)).filter(n => Number.isInteger(n) && n > 0);
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

function buildNote(out) {  const parts = [];
  const col = out.collect;
  if (col) parts.push(`采集：提交 ${col.tried} 张，成功 ${col.verified} 张，跳过 ${col.skipped} 张`);
  if (out.ingest && out.ingest.lines) parts.push(`明细落库 ${out.ingest.lines} 行（新 ${out.ingest.inserted || 0}）`);
  const ded = out.deduction;
  if (ded) {
    parts.push(ded.verified
      ? `抵扣额：易税给出 ${ded.verified} 张，合计 ${(ded.writtenCents / 100).toFixed(2)} 元`
      : `抵扣额：易税未给出（${ded.blocked + ded.failed} 张）`);
  }
  if (out.errors.length) parts.push(`注意：${out.errors.join('；')}`);
  return parts.join('；') || '本轮无可执行动作';
}

module.exports = {
  run, kick, drain, ingestLines, wake, recover, VERSION,
  _internal: {
    performUploadStep,
    /** 测试：替换单轮执行体（不碰外部/不写库） */
    setOneRoundForTest(fn) { oneRoundImpl = fn || oneRound; },
    /** 测试：直接入队（绕过 inTestRunner 拦截，仅供队列语义测试） */
    enqueueForTest(meta, invNos) { schedule(meta || {}, (invNos || []).map(String)); },
    /** 测试：清空队列与链状态 */
    resetForTest() { chain = Promise.resolve(); pending.clear(); flushScheduled = false; errorGroups = 0; oneRoundImpl = oneRound; },
  },
};
