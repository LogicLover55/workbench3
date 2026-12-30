'use strict';
/**
 * 同步收尾链（P1 异步化，2026-12-09）
 *
 * 背景：日常同步 120s 里约 52s 是收尾链 —— 自动采集（易税 4s 写节流，13 张票就是 52s 物理下限）、
 * 算抵扣额、表单发票抓取（CDP 渲染 + OCR）。这三步都不产出"同步结果"，只是把票往前推一步；
 * 人点完同步其实只想看台账有没有更新，没必要为收尾链干等。
 *
 * 做法（不改任何一步的内部逻辑，只改谁等它）：
 *   ① 收尾链移出同步请求，不再 await，改为提交后台任务；
 *   ② 后台任务走 bin/job-runner.js 子进程（与 scheduler 同一条已验证通道）：
 *      collect/attach 内部有网关 IO 与 CDP，放主服务进程会拖慢页面响应；
 *   ③ 状态写 job_run（job_key='post_sync'），一个 jobId 贯穿，可查询、可回看；
 *   ④ 串行锁：同一时刻只跑一条收尾链（易税 4s 节流下并发会互相打架）；
 *   ⑤ 超时自愈：超过 STALE_MINUTES 分钟检查执行进程，存活时保留占位。
 *
 * 语义变化（2026-12-09 用户确认）：POST /api/sync/daily 返回时，台账与单据状态已是最新
 * （recalc 仍在前台跑完），但采集/抵扣额/附件仍在后台补 —— 不再等于"票都采完了"。
 * 需要旧语义时 body.postSync='inline' 或环境变量 WB3_POST_SYNC=inline 可一键退回同步执行。
 *
 * 顺序不可换（与 syncDaily 原实现一致，理由见各段注释）：
 *   采集 → 算抵扣额 → 表单发票抓取 → 附件上传后补算抵扣额
 */

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const dbm = require('../repo/db');
const { cfg, withWriteTx } = require('./_core');

const JOB_KEY = 'post_sync';
const STALE_MINUTES = 30;
const VERSION = 'post-sync-v2';   // v2（2026-12-11）：加 ⑤ 借款单收款信息补抓

function readDetail(row) {
  try { return JSON.parse(row.detail_json) || {}; } catch (_) { return {}; }
}

/** 只传递结果中明确成功的源。缺失或损坏的结果不默认扩大到双源。 */
function tailSources(results) {
  const out = {};
  for (const key of ['oa', 'yishui']) {
    const value = results?.[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && value.ok !== false && value.failed !== true) out[key] = {};
  }
  return out;
}

function tailHealItems(results, options) {
  const items = ['yishuiLines', 'derivedDrift'];
  // 每日自愈在补跑收尾前已经恢复过上传队列，嵌套调用不再领取同一批待办。
  if (!options?.fromSelfHeal && Object.keys(tailSources(results)).length) items.unshift('uploadQueue');
  return items;
}

/** 结果与终态同时写入；过期子进程不得改写已结束的记录。 */
function finish(db, id, status, detail) {
  let json = JSON.stringify(detail);
  if (json.length > 60000) {
    json = JSON.stringify({ ...detail, result: { warn: '收尾结果过长，请核对各步骤记录' } });
  }
  db.prepare(`UPDATE job_run SET status=?, finished_at=datetime('now','localtime'), detail_json=?
    WHERE id=? AND job_key=? AND status='running'`).run(status, json, id, JOB_KEY);
}

function executorAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  // 信号 0 仅检查进程是否存在。无权查看时不能推定执行进程已退出。
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

/** 超时遗留的 running 判中断（进程被保活脚本杀掉/崩溃时不会自己回写） */
function staleCleanup(db) {
  const rows = db.prepare(`SELECT id, detail_json FROM job_run
    WHERE job_key=? AND status='running' AND started_at < datetime('now','localtime',?)`).all(JOB_KEY, `-${STALE_MINUTES} minutes`);
  let cleaned = 0;
  for (const r of rows) {
    const cur = readDetail(r);
    if (executorAlive(cur.executor?.pid)) continue;
    finish(db, r.id, 'failed', { ...cur, interrupted: true, reason: `超过 ${STALE_MINUTES} 分钟未回写，请核对执行结果` });
    cleaned++;
  }
  return cleaned;
}

function finishRun(id, status, patch) {
  return withWriteTx(db => {
    const row = db.prepare("SELECT detail_json FROM job_run WHERE id=? AND job_key=? AND status='running'").get(id, JOB_KEY);
    if (!row) return false;
    finish(db, id, status, { ...readDetail(row), ...patch });
    return true;
  });
}

function markFailed(runId, reason) {
  try {
    finishRun(runId, 'failed', { reason });
  } catch (_) { /* 兜底失败不再抛：主流程已返回，这里只影响留痕 */ }
}

/**
 * 收尾链执行体（唯一实现，前台 inline 与后台子进程共用同一份，
 * 避免"异步化后两条路逻辑分叉"这种最糟的情况）
 */
async function runTail({ results = {}, options = {} } = {}) {
  const opt = options || {};
  let collectAuto = null, collectAutoNote = null;
  let deductionAuto = null, deductionAutoNote = null;
  let attachGrab = null, attachGrabNote = null;
  let uploadAuto = null, uploadAutoNote = null;
  let loanPayee = null, loanPayeeNote = null;
  let passengerAuto = null, passengerAutoNote = null;
  let selfHeal = null, selfHealNote = null;
  let consistency = null, consistencyNote = null;

  if (results.yishui || results.oa) {
    // ① 自动采集：票在池里但没采到项目的先采（写易税，4s 节流在网关里）
    try {
      collectAuto = await require('./collect_auto').run({ operator: opt.operator || 'sync-bg', limit: Number(opt.collectLimit) || undefined });
    } catch (e) {
      collectAutoNote = `自动采集未执行：${e.message}（不影响同步结果，可稍后重跑 POST /api/v3/invoices/collect-run）`;
    }
    // ② 算抵扣额：只认易税结果（R-01 不变），易税不给就继续留在 missing 里报出来
    try {
      deductionAuto = await require('./deduction_auto').run({ operator: opt.operator || 'sync-bg', limit: Number(opt.deductionLimit) || undefined });
    } catch (e) {
      deductionAutoNote = `自动算抵扣额未执行：${e.message}（不影响同步结果，可稍后单独重跑 POST /api/v3/invoices/deduction-run）`;
    }
  }

  // ③ 表单内发票文件自动抓取：依赖 recalc 后的「待补票」状态，所以必须在重算之后
  if (results.oa) {
    try {
      const g = await require('./oa_attach_grab').grab({ apply: true, limit: Number(opt.attachLimit) || 20, operator: opt.operator || 'sync-bg' });
      attachGrab = { scanned: g.scanned, files: g.files, grabbed: g.grabbed, uploaded: g.uploaded, skipped: g.skipped, errors: g.errors.length, note: g.note };
    } catch (e) {
      attachGrabNote = `表单发票自动抓取未执行：${e.message}（不影响同步结果，可稍后在 OA 流程页点「抓取表单发票」补跑）`;
    }
  }

  // ③' 2026-12-22：等「上传后自动链」队列跑完再往下走。
  //   新库已在挂票时登记任务。退出前等待正在执行的步骤，避免留下外部结果未知的任务。
  //   旧库仍使用进程内队列，更需要等到执行结束。
  // 上传已入队后，抓取仍可能在写附件状态或审计时抛错。不能用返回统计推断队列为空。
  if (results.oa) {
    try {
      const d = await require('./post_upload_auto').drain();
      uploadAuto = { drained: d.drained, uploaded: attachGrab ? attachGrab.uploaded : null };
      if (d.errorGroups) uploadAuto.errorGroups = d.errorGroups;
      if (!d.drained) uploadAutoNote = '附件上传后的自动链达到等待轮次上限，仍有批次未完成';
      else if (d.errorGroups) uploadAutoNote = `附件上传后的自动链有 ${d.errorGroups} 个批次报告异常，请核对处理结果`;
    } catch (e) {
      uploadAutoNote = `附件上传后的自动链未等完：${e.message}，请核对采集与明细回抓结果`;
    }
  }

  // ④ 附件刚上传入池的票本轮再算一次（只捡已采到项目、本地缺抵扣额的）
  if (attachGrab && attachGrab.uploaded) {
    try {
      const again = await require('./deduction_auto').run({ operator: 'sync-attach', limit: 20 });
      deductionAuto = deductionAuto
        ? { ...deductionAuto, second: { tried: again.tried, verified: again.verified, candidates: again.candidates } }
        : again;
    } catch (e) {
      deductionAutoNote = `${deductionAutoNote ? deductionAutoNote + '；' : ''}附件上传后补算抵扣额未执行：${e.message}`;
    }
  }

  // ⑤ 借款单「收款信息」子表补抓（2026-12-11 用户裁决：挂进收尾链）
  // 为什么必须有这一步：借款凭单的收款单位在 OA 详情页子表「收款信息」，主表没有。同步只抓主表，
  // 于是新借款单 payee_company 为空 → 草稿只能判「职工借款 122111 + 申请人」，而同样业务的
  // 014 因为早期抓过明细能挂「应付账款 22020202 + 收款单位客商」。每单 1~2s，放后台不拖同步。
  // 幂等：默认只抓还没有 payee_company 的单，抓过的下一轮不再重复打 OA；人工填的字段不动。
  if (results.oa) {
    if (process.env.NODE_TEST_CONTEXT) {
      loanPayeeNote = '测试进程不做外部访问（NODE_TEST_CONTEXT），借款单收款信息抓取已跳过';
    } else try {
      loanPayee = await require('./loan_payee').fill({
        apply: true,
        limit: Number(opt.loanPayeeLimit) || 30,
        operator: opt.operator || 'sync-bg',
      });
      if (loanPayee.failed) loanPayeeNote = `借款单收款信息抓取：${loanPayee.failed} 单失败（可稍后在设置页点「借款单收款信息」补跑）`;
    } catch (e) {
      loanPayeeNote = `借款单收款信息抓取未执行：${e.message}（不影响同步结果，可稍后在设置页点「借款单收款信息」补跑）`;
    }
  }

  // ⑥ 铁路/航空票乘车人回填（2026-12-10）
  // 为什么放最后：这一步要下载票面 PDF 并调 Python(PyMuPDF) 提取，最慢且完全不产出同步结论，
  // 早跑只会拖住前面的写操作。只对「销方为空且没有乘车人」的票跑，一天通常 0~3 张。
  // 前置数据由同步链自己产生：invoice_ext.fillFromSync 已把票面地址记进 v3_invoice_face。
  if (results.yishui) {
    try {
      passengerAuto = require('./invoice_passenger').run({ operator: opt.operator || 'sync-bg', limit: Number(opt.passengerLimit) || 30 });
      if (passengerAuto && passengerAuto.skipped) passengerAutoNote = `乘车人回填跳过：${passengerAuto.note}`;
      else if (passengerAuto && passengerAuto.note) passengerAutoNote = passengerAuto.note;
    } catch (e) {
      passengerAutoNote = `乘车人回填未执行：${e.message}（不影响同步结果，可单独跑 python tools/face_passenger.py --apply）`;
    }
  }

  // ⑥' 链路自愈巡检（2026-12-22）：先自愈再质检（⑦ 看到的就是修复后的状态）。
  //   普通收尾先恢复已登记的上传待办。外部结果不明的任务交给人工核对。
  //   再只读易税补抓明细、重算并复查派生状态。测试进程跳过。
  if (process.env.NODE_TEST_CONTEXT) {
    selfHealNote = '测试进程不做链路自愈（NODE_TEST_CONTEXT），已跳过';
  } else try {
    selfHeal = await require('./self_heal').run({
      items: tailHealItems(results, opt), operator: opt.operator || 'sync-bg', fromTail: true,
    });
  } catch (e) {
    selfHealNote = `链路自愈未执行：${e.message}`;
  }

  // ⑦ 一致性质检（2026-12-16 收口）：只读重算 vs 库内派生，发现漂移就落 job_alerts（error 级），
  // 让「派生状态落后于事实」当天 09:20 自动暴露，不用等用户看到红字。不写库、不阻断同步。
  if (process.env.NODE_TEST_CONTEXT) {
    consistencyNote = '测试进程不做一致性质检（NODE_TEST_CONTEXT），已跳过';
  } else try {
    const rep = require('../../tools/consistency_check').runCheck({ samples: 5 });
    consistency = { ok: rep.ok, checked: rep.checked, driftCount: rep.driftCount, counts: rep.counts };
    if (!rep.ok) {
      consistencyNote = `一致性质检发现 ${rep.driftCount} 处派生漂移（状态 ${rep.counts.status}/下一步 ${rep.counts.nextAction}/需票字段 ${rep.counts.needFlags}/异常缺失 ${rep.counts.exceptionsMissing}/异常残留 ${rep.counts.exceptionsStale}）`;
      try {
        const alerts = require('../worker/alerts');
        const alertId = `consistency-${String(rep.generatedAt || '').slice(0, 10)}`;
        if (!alerts.readAll().some(x => x && x.id === alertId)) {
          alerts.append({
            id: alertId, level: 'error', jobKey: 'consistency_check',
            at: rep.generatedAt, message: consistencyNote,
            detail: { counts: rep.counts, samples: rep.samples },
          });
        }
      } catch (_) { /* 提醒写不进去不影响同步结论 */ }
    }
  } catch (e) {
    consistencyNote = `一致性质检未执行：${e.message}`;
  }

  return { collectAuto, collectAutoNote, deductionAuto, deductionAutoNote, attachGrab, attachGrabNote, uploadAuto, uploadAutoNote, loanPayee, loanPayeeNote, passengerAuto, passengerAutoNote, selfHeal, selfHealNote, consistency, consistencyNote };
}

/** 摘要：只留可读数字，detail_json 不塞原始明细（job_run 单行上限 60KB） */
function summarize(t) {
  const num = (o, ks) => {
    if (!o) return null;
    const r = {};
    for (const k of ks) if (o[k] != null) r[k] = o[k];
    return r;
  };
  return {
    collect: num(t.collectAuto, ['candidates', 'tried', 'verified', 'skipped', 'failed']),
    deduction: num(t.deductionAuto, ['candidates', 'tried', 'verified', 'skipped', 'failed']),
    deductionSecond: t.deductionAuto && t.deductionAuto.second ? t.deductionAuto.second : null,
    attach: num(t.attachGrab, ['scanned', 'files', 'grabbed', 'uploaded', 'skipped', 'errors']),
    uploadAuto: t.uploadAuto || null,
    selfHeal: t.selfHeal ? {
      fixed: t.selfHeal.fixed || 0, remaining: t.selfHeal.remaining || 0, errorCount: t.selfHeal.errorCount || 0,
      uploadQueue: num(t.selfHeal.items?.uploadQueue, ['fixed', 'remaining', 'review', 'error']),
      yishuiLines: t.selfHeal.items && t.selfHeal.items.yishuiLines ? { found: t.selfHeal.items.yishuiLines.found, fixed: t.selfHeal.items.yishuiLines.fixed, remaining: t.selfHeal.items.yishuiLines.remaining } : null,
      derivedDrift: t.selfHeal.items && t.selfHeal.items.derivedDrift ? { driftBefore: t.selfHeal.items.derivedDrift.driftBefore, fixed: t.selfHeal.items.derivedDrift.fixed, driftAfter: t.selfHeal.items.derivedDrift.driftAfter } : null,
      message: t.selfHeal.alert ? t.selfHeal.alert.message : null,
    } : null,
    loanPayee: num(t.loanPayee, ['total', 'hit', 'empty', 'failed', 'written']),
    passenger: num(t.passengerAuto, ['candidates', 'done', 'noText', 'image', 'failed']),
    consistency: t.consistency || null,
    notes: [t.collectAutoNote, t.deductionAutoNote, t.attachGrabNote, t.uploadAutoNote, t.loanPayeeNote, t.passengerAutoNote, t.selfHealNote, t.consistencyNote].filter(Boolean),
  };
}

/**
 * 后台任务入口（由 bin/job-runner.js 在子进程里调用）
 * runId 从环境变量传入 —— job-runner 只认 job_key，参数只能靠 env 带
 */
async function run(runId) {
  const id = Number(runId);
  const refused = warn => ({ status: 'failed', detail: { warn } });
  if (!Number.isSafeInteger(id) || id <= 0) return refused('收尾任务缺少有效占位编号');
  // 在任何可能的外部操作前记录执行者。此后若崩溃，外部结果未知，不盲目重跑。
  let options;
  try {
    options = withWriteTx(db => {
      const row = db.prepare("SELECT detail_json FROM job_run WHERE id=? AND job_key=? AND status='running'").get(id, JOB_KEY);
      if (!row) return null;
      const d = readDetail(row);
      if (d.executor) return null;
      const results = tailSources(d.options?.results);
      if (d.executor !== null || !Object.keys(results).length) {
        finish(db, id, 'failed', { ...d, reason: '收尾任务缺少可核实的来源或占位信息' });
        return null;
      }
      d.executor = { pid: process.pid, startedAt: new Date().toISOString() };
      db.prepare('UPDATE job_run SET detail_json=? WHERE id=?').run(JSON.stringify(d), id);
      return { ...d.options, results };
    });
  } catch (e) { return refused(`领取收尾任务失败：${e.message}`); }
  if (!options) return refused('收尾任务已领取、已结束或来源不明，未执行');

  const t0 = Date.now();
  let out, status = 'ok';
  try {
    out = await runTail({ results: options.results, options });
  } catch (e) {
    out = { collectAuto: null, collectAutoNote: `收尾链整体失败：${e.message}`, deductionAuto: null, deductionAutoNote: null, attachGrab: null, attachGrabNote: null, uploadAuto: null, uploadAutoNote: null, loanPayee: null, loanPayeeNote: null, passengerAuto: null, passengerAutoNote: null, selfHeal: null, selfHealNote: null };
    status = 'failed';
  }

  const notes = [out.collectAutoNote, out.deductionAutoNote, out.attachGrabNote, out.uploadAutoNote, out.loanPayeeNote, out.passengerAutoNote, out.selfHealNote, out.consistencyNote].filter(Boolean);
  const detail = {
    ...summarize(out),
    elapsedMs: Date.now() - t0,
    version: VERSION,
    warn: notes.length ? notes.join('；').slice(0, 500) : null,
  };

  try {
    if (!finishRun(id, status, { result: detail })) return refused('收尾任务占位已结束，请核对实际执行结果');
  } catch (e) { return refused(`收尾结果未能保存，请核对：${e.message}`); }

  return { status, detail, ...out };
}

/** 前台、后台与自愈共用占位。补跑资格检查和插入必须同属一个 BEGIN IMMEDIATE。 */
function reserve(optionsOrPlan) {
  try {
    return withWriteTx(db => {
      const staleCleaned = staleCleanup(db);
      const running = db.prepare("SELECT id, started_at FROM job_run WHERE job_key=? AND status='running' ORDER BY id DESC LIMIT 1").get(JOB_KEY);
      if (running) return {
        accepted: false, busy: true, jobId: running.id, startedAt: running.started_at, staleCleaned,
        reason: '上一轮收尾链仍在执行，本轮跳过',
      };
      const plan = typeof optionsOrPlan === 'function' ? optionsOrPlan(db) : { options: optionsOrPlan };
      if (!plan.options) return { accepted: false, ...plan };
      const options = { dailyRunId: null, ...plan.options, results: tailSources(plan.options.results) };
      if (!Object.keys(options.results).length) return { accepted: false, reason: '没有可收尾的成功来源' };
      const detail = JSON.stringify({ kind: 'sync-tail', version: VERSION, options, executor: null, at: new Date().toISOString() });
      if (detail.length > 20000) return { accepted: false, error: '收尾选项过长，无法安全保存' };
      const r = db.prepare(`INSERT INTO job_run (job_key, trigger, status, started_at, detail_json)
        VALUES (?,?, 'running', datetime('now','localtime'), ?)`)
        .run(JOB_KEY, options.trigger || 'manual', detail);
      return { accepted: true, jobId: Number(r.lastInsertRowid), prevStatus: plan.prevStatus };
    });
  } catch (e) {
    return { accepted: false, error: `提交收尾链失败：${e.message}` };
  }
}

/** 提交后台收尾链（主服务进程里调用，立即返回） */
function submit(options = {}) {
  if (process.env.NODE_TEST_CONTEXT) {
    return { accepted: false, skipped: true, reason: '测试上下文不启动后台收尾链' };
  }
  const c = cfg();
  const reserved = reserve(options);
  if (!reserved.accepted) return reserved;
  const { jobId } = reserved;

  const logPath = path.join(c.root, 'post_sync.log');
  let fd = null;
  try { fd = fs.openSync(logPath, 'a'); } catch (_) { fd = null; }

  let child = null;
  try {
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(c.root, 'bin', 'job-runner.js'), JOB_KEY], {
      cwd: c.root,
      env: { ...process.env, WB3_POST_SYNC_RUN_ID: String(jobId) },
      windowsHide: true,
      // detached：让后台链独立于本进程 —— 本进程无论是 HTTP 请求结束还是被保活脚本重启，
      // 都不会带走正在跑的 Tail（否则会出现"job_run 永远停在 running"的假卡死）
      detached: true,
      stdio: fd == null ? 'ignore' : ['ignore', fd, fd],
    });
  } catch (e) {
    markFailed(jobId, `子进程启动失败：${e.message}`);
    return { accepted: false, jobId, error: `子进程启动失败：${e.message}` };
  } finally {
    if (fd != null) {
      // spawn 时已把句柄复制给子进程，父进程这份可以关；延后几秒关，避开句柄复制的时序窗口
      const t = setTimeout(() => { try { fs.closeSync(fd); } catch (_) { /* 已关 */ } }, 5000);
      if (t.unref) t.unref();
    }
  }

  child.on('error', e => markFailed(jobId, `子进程异常：${e.message}`));
  // 子进程自己会回写结论；这里只兜"没回写就退了"（如被强杀）的情况
  child.on('exit', code => {
    const t = setTimeout(() => markFailed(jobId, `子进程退出（code=${code}）但未回写结论`), 3000);
    if (t.unref) t.unref();
  });
  try { child.unref(); } catch (_) { /* 老 node 无 unref */ }

  return {
    accepted: true, jobId, pid: child.pid,
    log: 'post_sync.log',
    statusUrl: `/api/v3/post-sync/status?jobId=${jobId}`,
    note: '收尾链已转入后台：台账与单据状态已是最新，采集/抵扣额/附件仍在补',
  };
}

/** 查询：不传 jobId 返回最近一次（只读，供 GET /api/v3/post-sync/status） */
function status(query = {}) {
  const c = cfg();
  const id = Number(query.jobId) || null;
  const db = dbm.open(c);   // 只读打开：本函数不写库
  try {
    const row = id
      ? db.prepare('SELECT * FROM job_run WHERE id=? AND job_key=?').get(id, JOB_KEY)
      : db.prepare('SELECT * FROM job_run WHERE job_key=? ORDER BY id DESC LIMIT 1').get(JOB_KEY);
    const running = db.prepare("SELECT id, started_at FROM job_run WHERE job_key=? AND status='running' ORDER BY id DESC LIMIT 1").get(JOB_KEY);
    if (!row) return { jobKey: JOB_KEY, jobId: null, status: 'none', running: running ? { jobId: running.id, startedAt: running.started_at } : null };
    let detail = null;
    try { detail = JSON.parse(row.detail_json || 'null'); } catch (_) { detail = null; }
    return {
      jobKey: JOB_KEY, jobId: row.id, status: row.status,
      trigger: row.trigger, startedAt: row.started_at, finishedAt: row.finished_at,
      detail,
      running: running ? { jobId: running.id, startedAt: running.started_at } : null,
    };
  } finally { db.close(); }
}

module.exports = { submit, reserve, run, runTail, tailSources, tailHealItems, status, summarize, VERSION, JOB_KEY, STALE_MINUTES };
