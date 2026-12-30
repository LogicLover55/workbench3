'use strict';
/**
 * 手动「我已就绪，立即重试」（2026-12-20，阶段 0 · A1）
 *
 * 场景：daily_sync 因环境未就绪被记为 blocked（不算失败、不自动重试）；用户打开 Chrome / 连上内网后，
 * 在健康栏点「我已就绪，立即重试」→ 本模块立刻起一个 job-runner 子进程跑一次该任务，并把结果写回
 * job_run（trigger='manual'）与 job_def.last_status。
 *
 * 为什么起子进程而不是在本进程里直接跑：daily_sync 内部大量 spawnSync，会把 API 服务卡住；
 * 与调度器走同一条路径（bin/job-runner.js）保证结果口径完全一致。
 * 测试进程一律拒绝（不启动真实抓取）。
 */
const path = require('node:path');
const { spawn } = require('node:child_process');
const dbm = require('../repo/db');
const jobs = require('./jobs');

const HARD_TIMEOUT_MS = 20 * 60 * 1000;

function retryJob(jobKey, cfg) {
  const key = String(jobKey || '');
  if (!jobs.JOBS[key] || jobs.JOBS[key].unimplemented) {
    const e = new Error(`没有这个定时任务：${key}`);
    e.code = 'NOT_FOUND';
    throw e;
  }
  if (process.env.NODE_TEST_CONTEXT) {
    const e = new Error('测试进程内不启动真实任务');
    e.code = 'EXTERNAL_DENIED';
    throw e;
  }
  const db = dbm.open(cfg, { write: true });
  let runId;
  try {
    const r = db.prepare("INSERT INTO job_run (job_key, trigger, status, started_at) VALUES (?, 'manual', 'running', datetime('now','localtime'))").run(key);
    runId = Number(r.lastInsertRowid);
  } finally { db.close(); }

  return runJobProcess(cfg, key, runId);
}

const MAX_DETAIL = 60000;
const SQLITE_CONSTRAINT_CHECK = 275;

/** 完整 JSON 超长时存摘要，不能切断 JSON，否则自愈巡检无法分辨成功来源。 */
function encodeDetail(detail) {
  const raw = JSON.stringify(detail);
  if (Buffer.byteLength(raw) <= MAX_DETAIL) return raw;
  const brief = { truncated: true };
  for (const key of ['actualStatus', 'migrationRequired', 'blocked', 'elapsedMs', 'warn', 'reason', 'notice']) {
    const v = detail[key];
    if (typeof v === 'string') brief[key] = v.slice(0, 500);
    else if (typeof v === 'number' || typeof v === 'boolean') brief[key] = v;
  }
  const add = (key, value) => {
    if (value === undefined || Buffer.byteLength(JSON.stringify({ ...brief, [key]: value })) > MAX_DETAIL) return false;
    brief[key] = value;
    return true;
  };
  const results = detail.results;
  if (!add('results', results) && results && typeof results === 'object' && !Array.isArray(results)) {
    const compact = Object.entries(results).map(([source, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [source, null];
      const counts = {};
      for (const k of ['ms', 'count', 'inserted', 'updated', 'ok', 'failed']) {
        if (typeof value[k] === 'number' || typeof value[k] === 'boolean') counts[k] = value[k];
      }
      return [source, counts];
    });
    add('results', Object.fromEntries(compact));
  }
  for (const key of ['sources', 'env', 'errors', 'skipped', 'summary']) add(key, detail[key]);
  return JSON.stringify(brief);
}

/** 仅在 SQLite 报出的失败约束与 job_run 上的旧四态 CHECK 完全一致时兼容。 */
function legacyStatusCheck(db, err, status) {
  if (err.errcode !== SQLITE_CONSTRAINT_CHECK || (status !== 'partial' && status !== 'blocked')) return false;
  const m = /^CHECK constraint failed:\s*(status\s+IN\s*\(([^)]+)\))\s*$/i.exec(err.message);
  if (!m || m[2].split(',').map(s => s.trim()).sort().join(',') !== "'failed','ok','running','skipped'") return false;
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='job_run'").get();
  const normalize = s => String(s).replace(/\s+/g, '').toLowerCase();
  return !!schema && normalize(schema.sql).includes('check(' + normalize(m[1]) + ')');
}

/** 先保存真实任务结果。定义表更新或通知失败都不应把已经完成的同步改成 failed。 */
function recordResult(cfg, key, runId, status, detail) {
  let db, table = 'job_run', persistenceError;
  const warning = message => {
    persistenceError = message;
    detail = { ...detail, warn: [message, detail.warn].filter(Boolean).join('；') };
  };
  try {
    db = dbm.open(cfg, { write: true });
    const update = db.prepare("UPDATE job_run SET status=?, finished_at=datetime('now','localtime'), detail_json=? WHERE id=? AND status='running'");
    let saved;
    try { saved = update.run(status, encodeDetail(detail), runId); }
    catch (e) {
      if (!legacyStatusCheck(db, e, status)) throw e;
      // 旧表无法表示事实，用 skipped 阻止再次发起同步，真实状态保存在详情和返回结果中。
      warning(`job_run 旧表不支持 ${status}，请迁移任务状态约束。本轮已执行，请勿重复同步`);
      detail = { ...detail, actualStatus: status, migrationRequired: true, blocked: status === 'blocked' };
      saved = update.run('skipped', encodeDetail(detail), runId);
    }
    if (!saved.changes) throw new Error('任务已结束或不存在');
    table = 'job_def';
    db.prepare("UPDATE job_def SET last_run_at=datetime('now','localtime'), last_status=? WHERE job_key=?").run(status, key);
  } catch (e) {
    warning(`${table} 记录失败（${String(e.message || e).slice(0, 200)}）。任务 #${runId} 实际状态为 ${status}，请核对后处理`);
  } finally {
    if (db) { try { db.close(); } catch (_) { /* 保留已写入的结论 */ } }
  }
  const out = { jobKey: key, runId, status, warn: detail.warn || null, detail };
  if (persistenceError) out.persistenceError = persistenceError;
  return out;
}

/** 两个入口都只监听同一个结果。error 后面还会收到 close，数据库操作统一在 Promise 完成后执行。 */
async function settleJob(child, cfg, key, runId, log) {
  const result = await new Promise(resolve => {
    let out = '', err = '', settled = false;
    const killer = setTimeout(() => {
      if (log) log(`${key} 超过 ${Math.round(HARD_TIMEOUT_MS / 60000)} 分钟，强制结束`);
      try { child.kill(); } catch (_) { /* 已退出 */ }
    }, HARD_TIMEOUT_MS);
    function done(code, error) {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (error) {
        resolve({ status: 'failed', detail: { reason: `子进程启动失败：${String(error.message || error).slice(0, 300)}` } });
        return;
      }
      const trimmed = out.trimEnd();
      const line = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
      let parsed;
      try { parsed = JSON.parse(line); } catch (_) { /* 无有效结果时保留输出末尾 */ }
      if (parsed?.status) {
        resolve({ status: parsed.status, detail: { ...parsed.detail, warn: parsed.warn || parsed.detail?.warn || null } });
      } else {
        // 保留原进程退出码口径，但没有可解析的来源时不能默认为全量同步成功。
        const reason = `子进程未返回有效结论（exit=${code}），请核对执行结果`;
        resolve({ status: code === 0 ? 'ok' : 'failed', detail: {
          reason, warn: reason, stderr: err, stdout: out.slice(-1500),
        } });
      }
    }
    child.on('error', e => done(null, e));
    child.on('close', code => done(code));
    // 协议约定结论在末行，前置日志不能挤掉结果。
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { out = (out + d).slice(-4 * 1024 * 1024); });
    child.stderr.on('data', d => { err = (err + d).slice(-1500); });
  });
  return recordResult(cfg, key, runId, result.status, result.detail);
}

async function runJobProcess(cfg, key, runId, log) {
  if (process.env.NODE_TEST_CONTEXT) throw Object.assign(new Error('测试进程内不启动真实任务'), { code: 'EXTERNAL_DENIED' });
  let child;
  try {
    const script = path.join(cfg.root, 'bin', 'job-runner.js');
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, key], {
      cwd: cfg.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WB3_SCHEDULER_CHILD: '1', WB3_DAILY_SYNC_RUN_ID: key === 'daily_sync' ? String(runId) : '' },
    });
  } catch (e) {
    return recordResult(cfg, key, runId, 'failed', { reason: `子进程启动失败：${String(e.message || e).slice(0, 300)}` });
  }
  return settleJob(child, cfg, key, runId, log);
}

module.exports = { retryJob, runJobProcess, settleJob };
