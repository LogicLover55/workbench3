'use strict';
/**
 * 常驻调度器（2026-12-07 新建）
 *
 * 背景：job_def 里 6 条计划任务（cron 齐全、enabled=1）从 2026-10-31 起就没再执行过 ——
 * 3.0 有任务定义但没有执行者（backend/worker/ 是空目录）。实测：2026-12-07 当天
 * 「立即同步」被手动点了 7 次、易税刷新 56 次。本文件补上执行者。
 *
 * 设计取舍：
 *   1. 独立进程（不是挂在 server.js 里）：主服务的保活/重启与调度互不牵连；
 *   2. 每个 job 再起一层子进程（bin/job-runner.js）：syncDaily 内部是 spawnSync，
 *      阻塞型的，放在主循环里会把 18888 健康端口一起卡死 → 保活脚本误判 → 重复拉起；
 *   3. 不碰任何业务逻辑：只读写 job_def / job_run，业务全部调既有实现（见 worker/jobs.js）；
 *   4. 默认启用，WB3_SCHEDULER=off 可一键关闭（不删文件、不改配置）。
 *
 * 健康检查：GET http://127.0.0.1:18888/ 返回各任务最近状态与下次运行时刻，供保活与人工查看。
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const dbm = require('../repo/db');
const { cronMatch, nextMatch, lastDueBefore } = require('./cron');
const jobDefs = require('./jobs');
const alerts = require('./alerts');

const TICK_MS = 30 * 1000;
const CATCHUP_WINDOW_MS = 4 * 3600 * 1000;
const JOB_HARD_TIMEOUT_MS = 20 * 60 * 1000;
const HEALTH_PORT = Number(process.env.WB3_SCHEDULER_PORT || 18888);

const state = {
  startedAt: null,
  ticks: 0,
  lastTickAt: null,
  running: new Set(),
  lastError: null,
  lastEvents: [],
};

let logFile = null;
let timer = null;
let healthServer = null;
let cfgRef = null;

const pad = n => String(n).padStart(2, '0');
const nowStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const dateStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function log(msg) {
  const line = `[${nowStr()}] ${msg}`;
  console.log('[wb3 scheduler] ' + msg);
  if (!logFile) return;
  try { fs.appendFileSync(logFile, line + '\n'); } catch (_) { /* 日志写失败不影响调度 */ }
}

function note(msg) {
  state.lastEvents.unshift(`${nowStr()} ${msg}`);
  if (state.lastEvents.length > 30) state.lastEvents.length = 30;
}

function openDb(cfg) { return dbm.open(cfg, { write: true }); }

function readJobs(cfg) {
  const db = openDb(cfg);
  try {
    return db.prepare('SELECT job_key, cron, enabled, last_run_at, last_status, note FROM job_def ORDER BY job_key').all();
  } finally { db.close(); }
}

function insertRun(cfg, jobKey, trigger) {
  const db = openDb(cfg);
  try {
    const r = db.prepare("INSERT INTO job_run (job_key, trigger, status, started_at) VALUES (?,?, 'running', datetime('now','localtime'))").run(jobKey, trigger);
    return Number(r.lastInsertRowid);
  } finally { db.close(); }
}

function finishRun(cfg, runId, status, detail) {
  const db = openDb(cfg);
  try {
    db.prepare("UPDATE job_run SET status=?, finished_at=datetime('now','localtime'), detail_json=? WHERE id=?")
      .run(status, detail == null ? null : JSON.stringify(detail).slice(0, 60000), runId);
  } finally { db.close(); }
}

function markDef(cfg, jobKey, status) {
  const db = openDb(cfg);
  try {
    db.prepare("UPDATE job_def SET last_run_at=datetime('now','localtime'), last_status=? WHERE job_key=?").run(status, jobKey);
  } finally { db.close(); }
}

/** 本分钟是否已有 schedule 记录（防同一分钟重复触发，也防重启后补重） */
function ranThisMinute(cfg, jobKey, now) {
  const db = openDb(cfg);
  try {
    const key = `${dateStr(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    return !!db.prepare("SELECT 1 FROM job_run WHERE job_key=? AND trigger='schedule' AND substr(started_at,1,16)=? LIMIT 1").get(jobKey, key);
  } finally { db.close(); }
}

/** 当天是否已有成功/进行中/已跳过的记录（补跑用） */
function ranToday(cfg, jobKey, now) {
  const db = openDb(cfg);
  try {
    return !!db.prepare("SELECT 1 FROM job_run WHERE job_key=? AND substr(started_at,1,10)=? AND status IN ('ok','running','partial','blocked','skipped') LIMIT 1").get(jobKey, dateStr(now));
  } finally { db.close(); }
}

/**
 * 2026-12-20（阶段 0 · A1）：失败退避 + 环境未就绪不重试。
 *
 * 旧行为：daily_sync 失败后 ranToday 仍为假 → catchup 每 30 秒重跑一次，12-13 / 12-19 各失败 479 次，
 * job_run 被重试噪音占满，真实错误被埋。新规则（attemptDecision，纯函数便于单测）：
 *   - 最近一次 ok / partial / skipped / running → 不再跑（今天已完成）
 *   - 最近一次 blocked（环境未就绪：Chrome 未开 / 未连内网）→ 不自动重试，等用户点「我已就绪，立即重试」或次日
 *   - 最近一次 failed → 当天第 n 次失败后等 BACKOFF_MS[n-1]（30秒 → 2分 → 10分 → 1小时），
 *     当天失败满 MAX_ATTEMPTS_PER_DAY 次即停
 */
const BACKOFF_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000, 60 * 60 * 1000];
const MAX_ATTEMPTS_PER_DAY = 5;

function parseLocalMs(ts) {
  if (!ts) return null;
  const t = Date.parse(String(ts).trim().replace(' ', 'T'));
  return Number.isFinite(t) ? t : null;
}

function attemptDecision(runs, nowMs) {
  const list = (Array.isArray(runs) ? runs : []).map(r => ({ status: String((r && r.status) || ''), at: parseLocalMs(r && (r.finished_at || r.started_at)) }));
  const last = list[list.length - 1] || null;
  if (!last) return { allow: true, reason: 'first', attempts: 0, nextAt: null };
  const attempts = list.length;
  if (last.status === 'running') return { allow: false, reason: 'running', attempts, nextAt: null };
  if (last.status === 'ok' || last.status === 'partial') return { allow: false, reason: 'done', attempts, nextAt: null };
  if (last.status === 'blocked') return { allow: false, reason: 'blocked', attempts, nextAt: null };
  if (last.status === 'skipped') return { allow: false, reason: 'skipped', attempts, nextAt: null };
  const fails = list.filter(r => r.status === 'failed').length;
  if (fails >= MAX_ATTEMPTS_PER_DAY) return { allow: false, reason: 'max_attempts', attempts, nextAt: null };
  const wait = BACKOFF_MS[Math.min(Math.max(fails - 1, 0), BACKOFF_MS.length - 1)];
  const nextAt = last.at == null ? nowMs : last.at + wait;
  return { allow: nowMs >= nextAt, reason: nowMs >= nextAt ? 'retry_due' : 'backoff', attempts, nextAt: nextAt > nowMs ? nextAt : null };
}

/** 某 job 当天的全部运行记录（按 id 升序） */
function readTodayRuns(cfg, jobKey, now) {
  const db = openDb(cfg);
  try {
    return db.prepare("SELECT status, started_at, finished_at FROM job_run WHERE job_key=? AND substr(started_at,1,10)=? ORDER BY id").all(jobKey, dateStr(now));
  } finally { db.close(); }
}

function runJobProcess(cfg, jobKey) {
  return new Promise((resolve) => {
    const script = path.join(cfg.root, 'bin', 'job-runner.js');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, jobKey], {
      cwd: cfg.root,
      env: { ...process.env, WB3_SCHEDULER_CHILD: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { if (out.length < 512 * 1024) out += d; });
    child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
    const killer = setTimeout(() => {
      log(`${jobKey} 超过 ${Math.round(JOB_HARD_TIMEOUT_MS / 60000)} 分钟，强制结束`);
      try { child.kill(); } catch (_) { /* 已退出 */ }
    }, JOB_HARD_TIMEOUT_MS);
    child.on('error', e => {
      clearTimeout(killer);
      resolve({ code: -1, parsed: null, stderr: String(e.message || e), out });
    });
    child.on('close', code => {
      clearTimeout(killer);
      let parsed = null;
      const lastLine = out.trim().split('\n').filter(Boolean).pop();
      if (lastLine) { try { parsed = JSON.parse(lastLine); } catch (_) { parsed = null; } }
      resolve({ code, parsed, stderr: err, out });
    });
  });
}

/** 2026-12-20：内置新任务（jobs.JOBS 里带 defaultCron 的）若 job_def 缺行则自动补一行，老库升级后也能按计划跑 */
function ensureBuiltinJobs(cfg) {
  const db = openDb(cfg);
  try {
    const have = new Set(db.prepare('SELECT job_key FROM job_def').all().map(r => r.job_key));
    let added = 0;
    for (const [key, def] of Object.entries(jobDefs.JOBS)) {
      if (!def || !def.defaultCron || have.has(key)) continue;
      db.prepare('INSERT INTO job_def (job_key, cron, enabled, note) VALUES (?,?,1,?)').run(key, def.defaultCron, def.note || '内置默认计划');
      added += 1;
    }
    return added;
  } finally { db.close(); }
}

const JOB_LABEL = {
  daily_sync: '每日同步',
  daily_backup: '数据库备份',
  monthly_balance: '月度余额',
  weekly_consistency: '每周一致性检查',
  ncc_session_keepalive: 'NCC 会话守护',
  voucher_precheck: '凭证预演',
  ncc_seq_sync: '序时账同步',
  self_heal: '链路自愈',
};

/**
 * 定时任务提醒（2026-12-11；2026-12-14 按用户要求分级）
 *  ① 落 app/data/job_alerts.json —— 前端读它做「常驻横幅 + 侧栏红字」；
 *  ② error / warn 才弹 Windows 桌面通知（tools/notify_toast.ps1）；
 *     info（如 NCC 未连内网主动跳过）只落文件，不弹窗 —— 环境未就绪不是失败。
 * 文案按级别分开：失败 / 需关注 / 有跳过项，不再一律叫「未完成」。
 * 只处理定时触发；手动同步由前端结果框负责。
 */
function notifyJob(key, status, level, message, trigger, detail) {
  if (process.env.NODE_TEST_CONTEXT) return;
  const label = JOB_LABEL[key] || key;
  const at = nowStr();
  const short = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  // 需关注类（每周一致性检查）把前 3 项拼进正文，只给总数看不出该干什么
  const top = level === 'warn' && detail && Array.isArray(detail.summary)
    ? detail.summary.slice(0, 3).map(s => `${s.label} ${s.count}`).join('；')
    : '';
  alerts.append({ at, jobKey: key, label, status, level, trigger, message: short, top });
  log(`提醒：${label} ${level}${short ? '，' + short : ''}`);
  if (level === 'info') return;

  const TITLE = { error: '失败', warn: '需关注' };
  const title = `${label}${TITLE[level] || '提醒'}`;
  const body = [short, top].filter(Boolean).join('｜').slice(0, 200) || (status === 'failed' ? '执行失败，详见调度日志' : '有告警');
  try {
    const ps = path.join(__dirname, '..', '..', 'tools', 'notify_toast.ps1');
    const child = spawn('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Title', title, '-Body', `${body}（${at.slice(11, 16)}）`],
      { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* 通知弹不出来不影响调度 */ });
    child.unref();
  } catch (e) {
    log(`弹通知失败：${e.message}`);
  }
}

function launch(cfg, job, trigger) {
  const key = job.job_key;
  if (state.running.has(key)) return;
  state.running.add(key);
  let runId = null;
  try {
    runId = insertRun(cfg, key, trigger);
  } catch (e) {
    state.running.delete(key);
    state.lastError = `写 job_run 失败：${e.message}`;
    log(state.lastError);
    return;
  }
  note(`启动 ${key}（${trigger}）`);
  log(`启动 ${key} trigger=${trigger} run#${runId} cron="${job.cron}"`);

  runJobProcess(cfg, key)
    .then(res => {
      let status = 'failed';
      if (res.parsed && res.parsed.status) status = res.parsed.status;
      else if (res.code === 0) status = 'ok';

      const detail = res.parsed
        ? { warn: res.parsed.warn || null, ...(res.parsed.detail || {}) }
        : { reason: `子进程异常退出（exit=${res.code}）`, stderr: res.stderr.slice(-1500), stdout: res.out.slice(-1500) };

      finishRun(cfg, runId, status, detail);
      markDef(cfg, key, status);

      // 2026-12-11：定时任务失败、或"跑了但有源没完成"（status=ok + warn）必须主动提醒。
      // 2026-12-14：warning 分级 —— error=真失败 / warn=需关注 / info=环境未就绪主动跳过。
      // 手动同步不弹：前端已有必须点「知道了」的结果框，再弹一次是噪音。
      const warnText = res.parsed ? (res.parsed.warn || null) : null;
      const notice = detail && detail.notice ? String(detail.notice) : null;
      const level = status === 'failed' ? 'error' : (warnText ? 'warn' : (notice ? 'info' : null));
      // 2026-12-18：voucher_precheck 这类 job 自己按稳定 id 落提醒（detail.selfAlert=true），
      // 这里不再重复 append，避免同一条提醒出现两遍（稳定 id 去重也归 job 自己管）。
      const selfAlert = !!(detail && detail.selfAlert);
      if (trigger !== 'manual' && level && !selfAlert) {
        notifyJob(key, status, level, warnText || notice || (detail && detail.reason) || '', trigger, detail);
      }

      const extra = warnText ? `，${warnText}` : (notice ? `，${notice}` : '');
      const secs = detail.elapsedMs != null ? `，${Math.round(detail.elapsedMs / 1000)}s` : '';
      note(`${key} → ${status}${secs}${extra}`);
      log(`${key} → ${status}${secs}${extra}`);
    })
    .catch(e => {
      const detail = { reason: `调度器内部错误：${String(e.message || e)}` };
      try { finishRun(cfg, runId, 'failed', detail); markDef(cfg, key, 'failed'); } catch (_) { /* 记录失败不再抛出 */ }
      state.lastError = detail.reason;
      note(`${key} → failed（内部错误）`);
      log(`${key} → failed（内部错误）：${detail.reason}`);
    })
    .finally(() => { state.running.delete(key); });
}

function tick(cfg) {
  state.ticks += 1;
  state.lastTickAt = nowStr();
  const now = new Date();
  let jobs;
  try {
    jobs = readJobs(cfg);
  } catch (e) {
    state.lastError = `读 job_def 失败：${e.message}`;
    log(state.lastError);
    return;
  }

  for (const job of jobs) {
    if (!job.enabled) continue;
    if (state.running.has(job.job_key)) continue;
    if (!job.cron) continue;
    // 未实现的任务不触发、不写 job_run —— 否则每天/每周往表里堆 skipped 空记录，
    // 反而掩盖真正需要看的失败。健康端口里 implemented:false 已足够说明它为何从未运行。
    if (jobDefs.JOBS[job.job_key] && jobDefs.JOBS[job.job_key].unimplemented) continue;

    let trigger = null;
    try {
      if (cronMatch(job.cron, now)) {
        if (!ranThisMinute(cfg, job.job_key, now)) trigger = 'schedule';
      } else if (jobDefs.JOBS[job.job_key] && jobDefs.JOBS[job.job_key].catchup) {
        const due = lastDueBefore(job.cron, now);
        if (due && (now.getTime() - due.getTime()) <= CATCHUP_WINDOW_MS && !ranToday(cfg, job.job_key, now)) {
          trigger = 'catchup';
        }
      }
    } catch (e) {
      state.lastError = `${job.job_key} cron 解析失败：${e.message}`;
      log(state.lastError);
      continue;
    }

    // 2026-12-25：仅 catchup（补跑）套 attemptDecision「当天已完成不再跑」；
    // 定时命中（trigger='schedule'）靠 ranThisMinute 去重即可。否则 */30 的会话保活
    // 在 00:00 首次 ok 后被当「今天已完成」，一直到次日才再跑 → 会话 8h 后必过期（NCC 显示需留意）。
    if (trigger === 'catchup') {
      try {
        const dec = attemptDecision(readTodayRuns(cfg, job.job_key, now), now.getTime());
        if (!dec.allow) trigger = null;
      } catch (e) {
        state.lastError = `${job.job_key} 退避判断失败：${e.message}`;
        trigger = null;
      }
    }
    if (trigger) launch(cfg, job, trigger);
  }
}

function snapshot() {
  const cfg = cfgRef;
  let jobs = [];
  try { jobs = readJobs(cfg); } catch (_) { jobs = []; }
  const now = new Date();
  return {
    ok: true,
    pid: process.pid,
    startedAt: state.startedAt,
    uptimeMinutes: state.startedAt ? Math.round((Date.now() - new Date(state.startedAt.replace(' ', 'T')).getTime()) / 60000) : 0,
    ticks: state.ticks,
    lastTickAt: state.lastTickAt,
    tickMs: TICK_MS,
    running: [...state.running],
    lastError: state.lastError,
    jobs: jobs.map(j => {
      let next = null;
      try { next = nextMatch(j.cron, now); } catch (_) { next = null; }
      return {
        jobKey: j.job_key,
        cron: j.cron,
        enabled: !!j.enabled,
        lastRunAt: j.last_run_at,
        lastStatus: j.last_status,
        nextRunAt: next ? nowStr(next) : null,
        note: j.note,
        implemented: !(jobDefs.JOBS[j.job_key] && jobDefs.JOBS[j.job_key].unimplemented),
      };
    }),
    recent: state.lastEvents,
  };
}

function startHealth(cfg) {
  const srv = http.createServer((req, res) => {
    const body = JSON.stringify(snapshot(), null, 2);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  });
  srv.on('error', e => {
    state.lastError = `健康端口 ${HEALTH_PORT} 绑定失败：${e.message}（调度继续，仅健康检查不可用）`;
    log(state.lastError);
  });
  srv.listen(HEALTH_PORT, '127.0.0.1', () => log(`健康检查 http://127.0.0.1:${HEALTH_PORT}/`));
  return srv;
}

/** 调度器重启时清理上一次遗留的 running 记录（父进程被杀，子进程状态永远停不下） */
function cleanupOrphans(cfg) {
  const db = openDb(cfg);
  try {
    const r = db.prepare(
      "UPDATE job_run SET status='failed', finished_at=datetime('now','localtime'), detail_json=? WHERE status='running'"
    ).run(JSON.stringify({ reason: '调度器重启，该次运行被中断（子进程可能已被结束）' }));
    return Number(r.changes || 0);
  } finally { db.close(); }
}

function start(cfg) {
  if (process.env.WB3_SCHEDULER === 'off') {
    console.log('[wb3 scheduler] 已按 WB3_SCHEDULER=off 关闭，不启动常驻调度');
    return null;
  }
  if (process.env.NODE_TEST_CONTEXT) {
    console.log('[wb3 scheduler] 检测到测试上下文，不启动常驻调度');
    return null;
  }
  cfgRef = cfg;
  logFile = path.join(cfg.root, 'scheduler.log');
  state.startedAt = nowStr();

  let jobs = [];
  try {
    const added = ensureBuiltinJobs(cfg);
    if (added) log(`内置任务补登记 ${added} 条（job_def 原缺行）`);
    jobs = readJobs(cfg);
  } catch (e) {
    log(`读 job_def 失败，调度不启动：${e.message}`);
    return null;
  }
  const orphans = cleanupOrphans(cfg);
  if (orphans) log(`清理遗留 running 记录 ${orphans} 条（上次进程被中断）`);
  log(`启动：${jobs.filter(j => j.enabled).length} 个任务启用 / 共 ${jobs.length} 个；tick ${TICK_MS / 1000}s`);

  // 不 unref：调度循环必须能独立 holding 进程。若健康端口绑定失败（如 18888 被占），
  // 端口 server 会触发 error 并释放，此时只有这个 interval 还在撑着进程，unref 掉就会静默退出。
  timer = setInterval(() => tick(cfg), TICK_MS);
  healthServer = startHealth(cfg);
  tick(cfg);

  return {
    stop() {
      if (timer) clearInterval(timer);
      if (healthServer) healthServer.close();
      log('已停止');
    },
    snapshot,
  };
}

if (require.main === module) {
  let cfg;
  try {
    cfg = require('../app/config').load();
  } catch (e) {
    console.error(`[wb3 scheduler] 启动失败：${e.message}`);
    process.exit(2);
  }
  const h = start(cfg);
  if (!h) process.exit(0);
  process.on('SIGINT', () => { h.stop(); process.exit(0); });
  process.on('SIGTERM', () => { h.stop(); process.exit(0); });
}

// 2026-12-14：导出名跟函数定义对齐（原名 notifyFailure 已改名 notifyJob，导出漏改 →
// server.js require 时抛 ReferenceError → 调度器整体未加载、cron 全停，日志
// 「[wb3 scheduler] 启动失败：notifyFailure is not defined」）。
module.exports = { start, tick, snapshot, notifyJob, attemptDecision, readTodayRuns, ensureBuiltinJobs, BACKOFF_MS, MAX_ATTEMPTS_PER_DAY, _state: state };
