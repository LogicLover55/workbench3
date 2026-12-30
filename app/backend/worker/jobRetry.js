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

  return new Promise((resolve) => {
    const script = path.join(cfg.root, 'bin', 'job-runner.js');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, key], {
      cwd: cfg.root, env: { ...process.env, WB3_SCHEDULER_CHILD: '1' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { if (out.length < 512 * 1024) out += d; });
    child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
    const killer = setTimeout(() => { try { child.kill(); } catch (_) { /* 已退出 */ } }, HARD_TIMEOUT_MS);

    const finish = (status, detail) => {
      const d2 = dbm.open(cfg, { write: true });
      try {
        d2.prepare("UPDATE job_run SET status=?, finished_at=datetime('now','localtime'), detail_json=? WHERE id=?")
          .run(status, JSON.stringify(detail || {}).slice(0, 60000), runId);
        d2.prepare("UPDATE job_def SET last_run_at=datetime('now','localtime'), last_status=? WHERE job_key=?").run(status, key);
      } finally { d2.close(); }
    };

    const done = (status, warn, detail) => {
      finish(status, detail);
      resolve({ jobKey: key, runId, status, warn: warn || null, detail: detail || null });
    };

    child.on('error', e => {
      clearTimeout(killer);
      done('failed', null, { reason: `子进程启动失败：${String(e.message || e).slice(0, 300)}` });
    });
    child.on('close', code => {
      clearTimeout(killer);
      const lastLine = out.trim().split('\n').filter(Boolean).pop();
      let parsed = null;
      try { parsed = lastLine ? JSON.parse(lastLine) : null; } catch (_) { parsed = null; }
      const status = parsed && parsed.status ? parsed.status : (code === 0 ? 'ok' : 'failed');
      const detail = parsed
        ? { warn: parsed.warn || null, ...(parsed.detail || {}) }
        : { reason: `子进程异常退出（exit=${code}）`, stderr: err.slice(-800), stdout: out.slice(-800) };
      done(status, parsed ? parsed.warn : null, detail);
    });
  });
}

module.exports = { retryJob };
