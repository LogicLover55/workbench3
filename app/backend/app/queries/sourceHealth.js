'use strict';
/**
 * 数据源健康度（2026-12-16 收口⑥）：把「掉线/会话过期」从各自报错里拎出来，做成一个统一的水表。
 *
 * 背景（审计结论 #4）：外部系统（OA / 易税 / NCC）靠本机调试 Chrome + 共享会话，会话 8h 过期、
 * 对方改版、Chrome 没开都是常态而不是事故；原来每个动作各自撞 401/502，用户看到红字才知道。
 * 本模块只读汇总 fetch_run 的近况 + NCC 会话文件年龄，推导每源健康度：
 *   ok / degraded / down / unknown（+ 人话原因 reasons / 预警 warns / 最近错误 lastError）。
 * 只读：不写库、不联网、不触发抓取、不 spawn 子进程；仅读取本机 ncc_session.json 的 mtime/内容。
 * 消费方：GET /api/v3/sources/health（声明式 read 动作）、/api/jobs 的 freshness 项。
 */
const { rt } = require('./_runtime');

const SOURCES = ['oa', 'yishui', 'ncc'];
const STALE_HOURS = 24;          // 与 dailyBrief.js#STALE_HOURS 一致
const NCC_EXPIRE_HOURS = 8;      // 与 ops/ncc-session.js#STALE_HOURS 一致
const NCC_WARN_HOURS = 6;        // 快到期预警（提前 2 小时）

/** 'YYYY-MM-DD HH:MM:SS'（本地时间）→ 毫秒；解析不了返回 null */
function toMs(ts) {
  if (!ts) return null;
  const t = Date.parse(String(ts).trim().replace(' ', 'T'));
  return Number.isFinite(t) ? t : null;
}

function shortErr(msg, n = 160) {
  const s = String(msg || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * 纯函数：从原始观测推导单源健康度（不读库、不取系统时间，nowMs 由调用方传入）。
 * @param {object} o {source,lastOkAt,failed7d,totalRuns,recent?,nccSession?}
 * @param {number} nowMs
 */
function derive(o, nowMs) {
  const recent = Array.isArray(o.recent) ? o.recent : [];
  const reasons = [];
  const warns = [];
  let health = 'ok';
  const degrade = (why) => { reasons.push(why); if (health === 'ok') health = 'degraded'; };

  let failStreak = 0;
  for (const r of recent) { if (r && r.status === 'failed') failStreak++; else break; }
  let lastFailed = null;
  for (const r of recent) { if (r && r.status === 'failed') { lastFailed = r; break; } }
  const lastRun = recent[0] || null;

  if (!o.totalRuns) {
    health = 'unknown';
    reasons.push('从未运行同步');
  } else {
    if (failStreak >= 2) {
      health = 'down';
      reasons.push(`连续 ${failStreak} 次失败${lastFailed && lastFailed.error_message ? '：' + shortErr(lastFailed.error_message) : ''}`);
    } else if (lastFailed && lastRun && lastRun.status === 'failed') {
      degrade(`最近一次失败${lastFailed.error_message ? '：' + shortErr(lastFailed.error_message) : ''}`);
    }
    const okMs = toMs(o.lastOkAt);
    if (!okMs) degrade('从未成功同步');
    else if (nowMs && nowMs - okMs > STALE_HOURS * 3600000) {
      degrade(`已 ${Math.floor((nowMs - okMs) / 3600000)} 小时未成功同步`);
    }
  }

  let nccSession = null;
  if (o.source === 'ncc' && o.nccSession) {
    const s = o.nccSession;
    nccSession = { exists: !!s.exists, ageMin: s.ageMin == null ? null : Number(s.ageMin), stale: !!s.stale };
    if (!s.exists) degrade('NCC 会话不存在（需要重新获取 NCC 会话）');
    else if (s.stale) {
      degrade(s.ageMin != null
        ? `NCC 会话已 ${Math.floor(s.ageMin / 60)} 小时未更新（超 ${NCC_EXPIRE_HOURS} 小时需重新获取）`
        : `NCC 会话已过期（超 ${NCC_EXPIRE_HOURS} 小时需重新获取）`);
    } else if (s.ageMin != null && s.ageMin >= NCC_WARN_HOURS * 60) {
      warns.push(`NCC 会话已用 ${Math.floor(s.ageMin / 60)} 小时，快到期（${NCC_EXPIRE_HOURS} 小时）`);
    }
  }

  return {
    source: o.source, health, reasons, warns,
    lastOkAt: o.lastOkAt || null,
    failed7d: Number(o.failed7d || 0),
    totalRuns: Number(o.totalRuns || 0),
    failStreak,
    lastRun: lastRun ? { status: lastRun.status, at: lastRun.finished_at || lastRun.started_at || null } : null,
    lastError: lastFailed ? { message: shortErr(lastFailed.error_message), at: lastFailed.finished_at || lastFailed.started_at || null } : null,
    ...(o.source === 'ncc' ? { nccSession } : {}),
  };
}

/** 读取本机 ncc_session.json 现状（只读文件；ops/ncc-session 的 sessionInfo 已做目录兜底） */
function readSession() {
  try {
    const s = require('../../ops/ncc-session').sessionInfo();
    return { exists: !!s.exists, ageMin: s.ageMin == null ? null : Number(s.ageMin), stale: !!s.stale };
  } catch (e) {
    return { exists: false, ageMin: null, stale: true };
  }
}

/**
 * 最近一次每日同步的结论（job_run 里 job_key='daily_sync' 的最后一条）。
 * 2026-12-20（阶段 0 · A1/A2）：blocked = 环境未就绪（不算失败、不自动重试），前端据此显示原因与「我已就绪，立即重试」。
 */
function lastDailySync(db) {
  try {
    const r = db.prepare("SELECT status, started_at, finished_at, detail_json FROM job_run WHERE job_key='daily_sync' ORDER BY id DESC LIMIT 1").get();
    if (!r || !r.status) return null;
    let d = {};
    try { d = JSON.parse(r.detail_json || '{}') || {}; } catch (_) { d = {}; }
    return {
      status: r.status,
      at: r.finished_at || r.started_at || null,
      blocked: r.status === 'blocked' || !!d.blocked,
      env: Array.isArray(d.env) ? d.env : [],
      notice: d.notice || null,
      warn: d.warn || null,
      reason: d.reason || null,
    };
  } catch (_) { return null; }
}

/** 读库汇总（只读连接）：每源取 lastOkAt / failed7d / totalRuns / 最近 10 次运行 */
function health(opts = {}) {
  const db = opts.db || rt().db;
  const nowMs = opts.nowMs == null ? Date.now() : opts.nowMs;
  const session = opts.nccSession !== undefined ? opts.nccSession : readSession();
  const items = SOURCES.map(src => {
    const ok = db.prepare("SELECT MAX(finished_at) t FROM fetch_run WHERE source_system=? AND status='ok'").get(src);
    const failed7d = db.prepare("SELECT COUNT(*) c FROM fetch_run WHERE source_system=? AND status='failed' AND started_at >= datetime('now','localtime','-7 days')").get(src).c;
    const total = db.prepare('SELECT COUNT(*) c FROM fetch_run WHERE source_system=?').get(src).c;
    const recent = db.prepare('SELECT status, error_message, started_at, finished_at FROM fetch_run WHERE source_system=? ORDER BY id DESC LIMIT 10').all(src);
    return derive({ source: src, lastOkAt: ok ? ok.t : null, failed7d, totalRuns: total, recent, nccSession: src === 'ncc' ? session : undefined }, nowMs);
  });
  const dailySync = lastDailySync(db);
  let dangling = null;
  try {
    const d = require('./writeDangling').dangling({ db, nowMs });
    dangling = { count: d.count, ids: d.items.map(x => x.id).slice(0, 20) };
  } catch (_) { dangling = null; }
  return {
    checkedAt: new Date(nowMs).toISOString(),
    allOk: items.every(x => x.health === 'ok') && !(dailySync && dailySync.blocked),
    items,
    dailySync,
    dangling,
  };
}

module.exports = { SOURCES, STALE_HOURS, NCC_EXPIRE_HOURS, NCC_WARN_HOURS, derive, health, lastDailySync };
