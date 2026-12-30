'use strict';
/**
 * 3.0 原生：同步与任务读模型（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/syncQuery.js。直接读 v3_ 视图。
 */
const { rt } = require('./_runtime');

function runs(q = {}) {
  const repo = rt().repo;
  const limit = Math.min(200, Math.max(1, Number(q.limit) || 30));
  const where = ['1=1'], args = [];
  if (q.source) { where.push('source_system=?'); args.push(q.source); }
  if (q.status) { where.push('status=?'); args.push(q.status); }
  const items = repo.all(`SELECT id, source_system, fetch_type, range_start, range_end, status,
      total_count, inserted_count, updated_count, failed_count, error_message,
      started_at, finished_at
    FROM v3_fetch_run WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, [...args, limit]);
  return { total: items.length, items };
}

function jobs() {
  const repo = rt().repo;
  const defs = repo.all('SELECT * FROM v3_job_def ORDER BY job_key');
  return defs.map(d => {
    const last = repo.get(`SELECT id, status, started_at, finished_at, detail_json FROM v3_job_run
      WHERE job_key=? ORDER BY id DESC LIMIT 1`, [d.job_key]);
    return {
      key: d.job_key, cron: d.cron, enabled: d.enabled === 1, note: d.note,
      lastRunAt: d.last_run_at, lastStatus: d.last_status,
      lastRun: last ? {
        id: last.id, status: last.status, startedAt: last.started_at, finishedAt: last.finished_at,
      } : null,
      runCount: repo.get('SELECT COUNT(*) c FROM v3_job_run WHERE job_key=?', [d.job_key]).c,
    };
  });
}

/** 各源最后成功时间与近 7 天失败数 */
function freshness() {
  const repo = rt().repo;
  const srcs = ['oa', 'yishui', 'ncc'];
  return srcs.map(s => {
    const ok = repo.get(`SELECT MAX(finished_at) t FROM v3_fetch_run WHERE source_system=? AND status='ok'`, [s]);
    const fail = repo.get(`SELECT COUNT(*) c FROM v3_fetch_run WHERE source_system=? AND status='failed'
      AND started_at >= datetime('now','-7 days')`, [s]);
    const total = repo.get('SELECT COUNT(*) c FROM v3_fetch_run WHERE source_system=?', [s]);
    return { source: s, lastOkAt: ok ? ok.t : null, failed7d: fail ? fail.c : 0, totalRuns: total ? total.c : 0 };
  });
}

module.exports = { runs, jobs, freshness };
