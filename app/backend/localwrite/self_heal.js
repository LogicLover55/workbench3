'use strict';
/**
 * 链路自愈巡检（2026-12-22）
 *
 * 背景：工作台多条链路已有兜底（同步退避、采集/抵扣全库候选、销方税号存量自愈、收尾链 drain），
 * 但仍有一类缺口——「事实已经具备、工作台自己就能补跑，却只能挂异常等人点」。典型：
 *   · 票已采到项目（collection_status=collected）但本地没有易税明细行（上传后自动链中断的残留），
 *     采集按钮组不出报文、抵扣候选扫不到它，只能人工再点上传/同步；
 *   · 派生状态/异常与事实重算不一致（历史手工改库、只改了一半）——一致性质检只报不修；
 *   · 收尾链子进程失败/中断后，没有下一轮自动重跑，要等第二天 9:15；
 *   · 资金计划单刷新只有手动按钮，新结束的计划单不会自动进委托付款待选。
 *
 * 原则（与既有口径一致）：
 *   ① 只读易税、本地重算、恢复已登记的上传任务或未启动的收尾。未确认的外部结果不重发；
 *   ② 先发现、先留痕（self_heal 审计 + 自愈任务提醒），能自动补跑的后台补跑并复查；
 *   ③ 补不上的如实记 remaining，下一轮继续，不假成功。
 *
 * 调用方：
 *   · post_sync.runTail 末尾（普通收尾恢复上传队列、补易税明细、修复派生漂移）；
 *   · worker/jobs.js#runSelfHeal（每日定时 self_heal 任务：再加 entrustPlans 与上轮收尾链失败重跑）。
 */
const dbm = require('../repo/db');
const { cfg, withWriteTx, logOperation, now } = require('./_core');
const rt = require('../gateway/runtime');

const VERSION = 'self-heal-v1';

const msgOf = e => String((e && e.message) || e).slice(0, 200);
const pad2 = n => String(n).padStart(2, '0');
const ymdLocal = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/**
 * ① 已采集但本地无易税明细行 → 只读易税补抓明细（post_upload_auto.ingestLines，幂等）。
 *   排除 T0 形式发票 / 95 其他票据（本来就没有易税明细行，不算缺口）；
 *   排除已算过抵扣额（deductible_cents 非空）的历史已闭环票——它们不再需要明细行，
 *   否则像 583（10 月借款凭单附件票，抵扣 271.70 已算、单据已 closed、易税提交清单查无行）会天天被当缺口重试。
 */
async function healYishuiLines(opt = {}) {
  const c = cfg();
  const limit = Math.min(50, Math.max(1, Number(opt.limit) || 20));
  const db = dbm.open(c);
  const missing = new Set();
  try {
    const candidates = db.prepare(`SELECT i.invoice_no FROM invoice i
       WHERE i.collection_status='collected'
         AND i.deductible_cents IS NULL
         AND IFNULL(i.invoice_type,'') NOT IN ('T0','95')
         AND NOT EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no)
       ORDER BY i.id DESC`).iterate();
    // 历史票面可能同号多行。只按查询入参去重，明细仍由 ingestLines 按项目和源行处理。
    for (const row of candidates) {
      const no = String(row.invoice_no ?? '');
      if (!no.trim()) continue;
      missing.add(no);
      if (missing.size >= limit) break;
    }
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  const nos = [...missing];
  if (!nos.length) return { found: 0, fixed: 0, remaining: 0, invNos: [] };

  let r = null, error = null;
  try { r = await require('./post_upload_auto').ingestLines(nos); }
  catch (e) { error = msgOf(e); }

  const db2 = dbm.open(c);
  let fixed = 0;
  try {
    const ph = nos.map(() => '?').join(',');
    // 复查同一批票号的实际明细。票面行增删不能改变修复数。
    fixed = db2.prepare(`SELECT DISTINCT inv_no FROM yishui_invoice_line
        WHERE inv_no IN (${ph})`).all(...nos).length;
  } finally { try { db2.close(); } catch (e) { /* ignore */ } }
  const remaining = nos.length - fixed;
  const out = { found: nos.length, fixed, remaining, invNos: nos.slice(0, 20), lines: (r && r.lines) || 0 };
  if (error) out.error = error;
  if (r && Array.isArray(r.notes) && r.notes.length) out.notes = r.notes.slice(0, 6);
  return out;
}

/**
 * ② 派生状态/异常漂移 → 自动重算修复 + 复查（本地写，幂等）。
 *   一致性质检只读不修；这里对漂移涉及的单据跑 sync.recalc({apply:true})，再复查剩余漂移。
 */
function healDerivedDrift(opt = {}) {
  const chk = require('../../tools/consistency_check');
  const before = chk.runCheck({ samples: 99999 });
  if (before.ok) return { checked: before.checked, driftBefore: 0, fixed: 0, driftAfter: 0, countsBefore: null, countsAfter: null, docIds: [] };

  const docIds = new Set();
  for (const k of ['status', 'nextAction', 'needFlags', 'exceptionsMissing', 'exceptionsStale']) {
    for (const x of (before.samples && before.samples[k]) || []) {
      const id = Number(x && x.oaId);
      if (Number.isInteger(id) && id > 0) docIds.add(id);
    }
  }
  const ids = [...docIds];
  let recalcError = null;
  try {
    if (ids.length) require('./sync').recalc({ docIds: ids, apply: true, resolveExceptions: true });
    else require('./sync').cleanupStaleExceptions();   // 只有无主残留异常时，清过期异常即可
  } catch (e) { recalcError = msgOf(e); }

  const after = chk.runCheck({ samples: 20 });
  const out = {
    checked: before.checked,
    driftBefore: before.driftCount, countsBefore: before.counts,
    driftAfter: after.driftCount, countsAfter: after.counts,
    fixed: Math.max(0, before.driftCount - after.driftCount),
    docIds: ids.slice(0, 30),
    remainingSamples: after.samples,
  };
  if (recalcError) out.error = recalcError;
  return out;
}

/**
 * ③ 资金计划单/调整申请每日自动刷新（只读 OA + 本地落库，幂等）。
 *   原来只有委托付款页的手动「刷新计划单」按钮；新结束的单不会自动进来。
 *   距上次成功刷新不足 20 小时则跳过（同一天被手动刷新过就不再打 OA）。
 */
async function refreshEntrustPlans(opt = {}) {
  const c = cfg();
  let last = null;
  try {
    const db = dbm.open(c);
    try { last = (db.prepare('SELECT MAX(fetched_at) m FROM v3_entrust_plan_doc').get() || {}).m || null; }
    finally { try { db.close(); } catch (e) { /* ignore */ } }
  } catch (e) { last = null; }
  if (last) {
    const t = Date.parse(String(last).replace(' ', 'T'));
    if (Number.isFinite(t) && Date.now() - t < 20 * 3600 * 1000) return { skipped: true, reason: '20 小时内已刷新过', lastAt: last };
  }
  const r = await require('./entrust').refreshPlans({ body: {} });
  return {
    skipped: false,
    scanned: r.scanned != null ? r.scanned : null,
    plans: r.plans != null ? r.plans : null,
    rows: r.rows != null ? r.rows : null,
    adjustPlans: r.adjustPlans != null ? r.adjustPlans : null,
    skippedDocs: Array.isArray(r.skipped) ? r.skipped.length : (r.skipped != null ? r.skipped : null),
  };
}

/** ④ 只补最新每日同步未启动的收尾。记录不全或执行中断时，外部操作结果不明，留待核对。 */
function recoveryPlan(db) {
  const { tailSources } = require('./post_sync');
  const daily = db.prepare(`SELECT id,status,detail_json FROM job_run
    WHERE job_key='daily_sync' AND substr(started_at,1,10)=? ORDER BY id DESC LIMIT 1`).get(ymdLocal());
  if (!daily || (daily.status !== 'ok' && daily.status !== 'partial')) {
    return { reason: `今日 daily_sync 状态 ${daily ? daily.status : '无记录'}，不补跑收尾链` };
  }
  const review = reason => ({ review: true, reason: `同步 #${daily.id} ${reason}，请核对后处理` });
  let successful;
  try { successful = JSON.parse(daily.detail_json)?.results; } catch (_) { /* 无法确认来源 */ }
  const results = tailSources(successful);
  if (!Object.keys(results).length) {
    if (successful?.ncc && Object.keys(successful).length === 1) return { reason: '本轮仅 NCC 同步成功，无需收尾' };
    return review('成功来源缺失或无法识别');
  }

  // daily_sync 先占位，收尾 id 才会产生。同一秒完成的多轮同步也能按 id 严格区分。
  const rows = db.prepare("SELECT id,status,detail_json FROM job_run WHERE job_key='post_sync' AND id>? ORDER BY id DESC").iterate(daily.id);
  const options = { dailyRunId: daily.id, trigger: 'self_heal', fromSelfHeal: true, results };
  for (const row of rows) {
    let previous;
    try { previous = JSON.parse(row.detail_json); } catch (_) { /* 旧记录不能可靠归属 */ }
    const orig = previous?.options;
    if (!orig || !Object.hasOwn(orig, 'dailyRunId')) return review(`收尾 #${row.id} 的批次不明`);
    if (orig.dailyRunId !== daily.id) continue;  // 页面单独同步或其他批次
    if (row.status === 'ok' || row.status === 'partial') return { reason: '本轮已有完成的收尾记录' };
    if (row.status !== 'failed' || previous.executor !== null) return review(`收尾 #${row.id} 的外部执行结果不明`);
    // 仅恢复未进入执行体的失败任务，且来源不超出原始范围和本批成功范围的交集。
    const allowed = tailSources(orig.results);
    for (const source of Object.keys(results)) if (!allowed[source]) delete results[source];
    if (!Object.keys(results).length) return review('收尾与本轮成功来源不一致');
    for (const key of ['collectLimit', 'deductionLimit', 'attachLimit', 'loanPayeeLimit', 'passengerLimit']) {
      if (orig[key] != null) options[key] = orig[key];
    }
    return { options, prevStatus: row.status };
  }
  return { options, prevStatus: '缺失' };
}

async function tailHealth() {
  const post = require('./post_sync');
  const claim = post.reserve(recoveryPlan);
  if (!claim.accepted) return { ran: false, ...claim };
  const out = await post.run(claim.jobId);
  return { ran: true, jobId: claim.jobId, prevStatus: claim.prevStatus, status: out.status, warn: out.detail?.warn || null };
}

/** 把巡检结果整理成一条提醒文案（纯函数，供自愈任务写 job_alerts 与测试用）；无问题时返回 null */
function alertOf(out) {
  const it = (out && out.items) || {};
  const parts = [];
  const yl = it.yishuiLines;
  if (yl && yl.error) parts.push(`已采集缺易税明细补抓失败：${yl.error}`);
  else if (yl && yl.found > 0) parts.push(`已采集缺易税明细 ${yl.found} 张：已补抓 ${yl.fixed || 0} 张${yl.remaining ? `，仍缺 ${yl.remaining} 张（下轮继续）` : ''}`);
  const dd = it.derivedDrift;
  if (dd && dd.error) parts.push(`派生状态漂移自动修复失败：${dd.error}`);
  else if (dd && dd.driftBefore > 0) parts.push(`派生状态漂移 ${dd.driftBefore} 处：已自动重算修复 ${dd.fixed || 0} 处${dd.driftAfter ? `，仍漂移 ${dd.driftAfter} 处需关注` : ''}`);
  const tl = it.tail;
  if (tl && tl.error) parts.push(`收尾链重跑失败：${tl.error}`);
  else if (tl && tl.review) parts.push(tl.reason);
  else if (tl && tl.ran) parts.push(`上轮收尾链未成功（${tl.prevStatus || '缺失'}），已自动重跑（${tl.status || 'ok'}）`);
  const uq = it.uploadQueue;
  if (uq && uq.error) parts.push(`上传队列恢复失败：${uq.error}`);
  if (uq && (uq.fixed || uq.remaining || uq.review)) {
    parts.push(`上传队列已恢复 ${uq.fixed || 0} 项，剩余 ${uq.remaining || 0} 项，其中 ${uq.review || 0} 项需核对外部结果`);
  }
  const ep = it.entrustPlans;
  if (ep && ep.error) parts.push(`资金计划单自动刷新失败：${ep.error}`);
  if (!parts.length) return null;
  return { level: 'warn', message: `链路自愈：${parts.join('；')}`.slice(0, 400), parts };
}

/**
 * 总入口。
 * @param {object} opt { items?: string[], withTail?: boolean, operator?: string, limit?: number }
 *   items 默认包括上传队列，补跑收尾时只传 yishuiLines、derivedDrift，避免递归补跑。
 *   withTail=true 时追加「上轮收尾链失败重跑」。
 */
async function run(opt = {}) {
  const out = { version: VERSION, at: now(), skipped: null, items: {}, notes: [], fixed: 0, remaining: 0, errorCount: 0 };
  if (rt.inTestRunner()) { out.skipped = '测试进程不做自愈（NODE_TEST_CONTEXT）'; return out; }
  const items = Array.isArray(opt.items) && opt.items.length ? opt.items : ['uploadQueue', 'yishuiLines', 'derivedDrift', 'entrustPlans'];
  const has = k => items.includes(k);

  if (has('uploadQueue')) {
    try { out.items.uploadQueue = await require('./post_upload_auto').recover(); }
    catch (e) { out.items.uploadQueue = { fixed: 0, remaining: 0, review: 0, error: msgOf(e) }; }
  }
  if (has('yishuiLines')) {
    try { out.items.yishuiLines = await healYishuiLines(opt); }
    catch (e) { out.items.yishuiLines = { found: 0, fixed: 0, remaining: 0, error: msgOf(e) }; }
  }
  if (has('derivedDrift')) {
    try { out.items.derivedDrift = healDerivedDrift(opt); }
    catch (e) { out.items.derivedDrift = { driftBefore: 0, fixed: 0, driftAfter: 0, error: msgOf(e) }; }
  }
  if (has('entrustPlans')) {
    try { out.items.entrustPlans = await refreshEntrustPlans(opt); }
    catch (e) { out.items.entrustPlans = { skipped: false, error: msgOf(e) }; }
  }
  if (opt.withTail) {
    try { out.items.tail = await tailHealth(opt); }
    catch (e) { out.items.tail = { ran: false, error: msgOf(e) }; }
  }

  // 汇总
  const it = out.items;
  if (it.yishuiLines) { out.fixed += Number(it.yishuiLines.fixed) || 0; out.remaining += Number(it.yishuiLines.remaining) || 0; if (it.yishuiLines.error) out.errorCount += 1; }
  if (it.derivedDrift) { out.fixed += Number(it.derivedDrift.fixed) || 0; out.remaining += Number(it.derivedDrift.driftAfter) || 0; if (it.derivedDrift.error) out.errorCount += 1; }
  if (it.tail) {
    if (it.tail.ran && it.tail.status === 'ok') out.fixed += 1;
    if (it.tail.review) out.remaining += 1;
    if (it.tail.error || (it.tail.ran && it.tail.status !== 'ok')) out.errorCount += 1;
  }
  if (it.uploadQueue) {
    out.fixed += Number(it.uploadQueue.fixed) || 0;
    out.remaining += Number(it.uploadQueue.remaining) || 0;  // 已包含 review
    if (it.uploadQueue.error) out.errorCount += 1;
  }
  if (it.entrustPlans && it.entrustPlans.error) out.errorCount += 1;
  const alert = alertOf(out);
  out.alert = alert;

  // 有动作/有发现才写审计，避免每天刷一条空记录
  if (alert) {
    try {
      withWriteTx(db => logOperation(db, {
        operationType: 'self_heal', objectType: 'self_heal', objectId: ymdLocal(),
        before: null,
        after: {
          fixed: out.fixed, remaining: out.remaining, errorCount: out.errorCount,
          yishuiLines: it.yishuiLines || null,
          derivedDrift: it.derivedDrift ? { driftBefore: it.derivedDrift.driftBefore, fixed: it.derivedDrift.fixed, driftAfter: it.derivedDrift.driftAfter, countsBefore: it.derivedDrift.countsBefore } : null,
          tail: it.tail || null,
          uploadQueue: it.uploadQueue || null,
          entrustPlans: it.entrustPlans || null,
          message: alert.message,
        },
        operator: opt.operator || 'self-heal',
      }));
    } catch (e) { out.notes.push(`自愈审计写入失败：${msgOf(e)}`); }
  }
  return out;
}

module.exports = {
  run, healYishuiLines, healDerivedDrift, refreshEntrustPlans, tailHealth, alertOf, VERSION,
};
