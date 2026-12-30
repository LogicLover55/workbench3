'use strict';
/**
 * 本地写入模块 · 共享基础设施（2026-12-02 新建，9 个无争议接口专用）
 *
 * 背景：3.0 已接通外部写网关（backend/gateway/，连 NCC/易税/OA），本模块补的是另一类写入——
 * 只改 3.0 自己的 SQLite 业务表，不连外部系统。范式照抄 2.1 写接口的统一约定（见
 * legacy/v2_workbench2/backend/controllers/oa.js 顶部注释）：
 *   - 默认 dry-run，返回 before/after 预览；body.apply === true 才真正落库
 *   - 落库后写 operation_log（审计，字段与 2.1 repositories/auditRepo.js#logOperation 逐字段一致）
 *   - 涉及状态字段的写入，返回体里附带只读的 recalc 预演（Q.recalcPreview，已存在于 3.0），
 *     但不在本模块里持久化状态重算结果（那是 sync.recalc 本身的范围，5 个有争议 key 之一，
 *     正等用户裁决；本模块只负责把这一次写操作涉及的字段写对、审计写对，不越界重建那台引擎）。
 *
 * 连接：复用 backend/repo/db.js#open(cfg,{write:true})，与只读运行时（app/queries/_runtime.js）
 * 完全分离的独立连接——只读运行时坚持"只接受只读连接"的断言不能破。写连接按请求开关即用即关，
 * 9 个接口都是人工点击频率，不追求连接池。
 *
 * 注意：backend/localwrite/closing.js 不是本次任务产出——那是 closing.setState（5 个有争议 key
 * 之一）的实现，疑似同一时间段由另一进程/会话落地。本模块与之无依赖关系，未读取/引用/修改该文件。
 *
 * 2026-12-02 测试隔离修复：本模块的 cfg() 读 backend/app/config.js#load()，最终落到
 * repo/db.js#open 解析数据库路径时会读 process.env.WB3_DB（优先于 cfg.app.db）——这是
 * db.js 已有的能力，不是本次新加的口子。tests/api/_h.js 在 require 任何后续模块之前设置好
 * WB3_DB 指向独立的 db/test.db（从生产库 VACUUM INTO 出的副本），本模块据此自动重定向，
 * 不需要在这里额外做"接受外部 cfg 注入"的机制。
 */
const dbm = require('../repo/db');

let _cfg = null;
function cfg() {
  if (_cfg) return _cfg;
  _cfg = require('../app/config').load();
  return _cfg;
}

/** 本地写事务：开独立可写连接，BEGIN IMMEDIATE…COMMIT/ROLLBACK，用完关闭（不留长连接） */
function withWriteTx(fn) {
  const db = dbm.open(cfg(), { write: true });
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn(db);
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    throw e;
  } finally {
    try { db.close(); } catch (e3) { /* ignore */ }
  }
}

/** 现在时刻：格式与 2.1 normalizers/date.js#now 一致（本地时间 'YYYY-MM-DD HH:MM:SS'） */
function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 审计：写 operation_log。字段对齐 2.1 auditRepo.logOperation
 * （operation_type, object_type, object_id, before_json, after_json, operator, operated_at）。
 * 必须在同一个写事务里调用（传入的 db 是 withWriteTx 给的那个连接），保证"业务写"与"审计写"原子。
 */
function logOperation(db, { operationType, objectType, objectId, before = null, after = null, operator = 'web', batchId = null, batchSummary = null }) {
  // 2026-12-21 B5：批量操作带 batchId/batchSummary；旧库缺列时退回旧写法
  const args = [
    operationType, objectType, String(objectId),
    before != null ? JSON.stringify(before) : null,
    after != null ? JSON.stringify(after) : null,
    operator, now(),
  ];
  try {
    db.prepare(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at,batch_id,batch_summary)
         VALUES (?,?,?,?,?,?,?,?,?)`).run(...args,
      batchId || null, batchSummary ? (typeof batchSummary === 'string' ? batchSummary : JSON.stringify(batchSummary)) : null);
  } catch (e) {
    db.prepare(`INSERT INTO operation_log (operation_type,object_type,object_id,before_json,after_json,operator,operated_at)
         VALUES (?,?,?,?,?,?,?)`).run(...args);
  }
}

function err(code, message, extra) { return Object.assign(new Error(message), { code }, extra || {}); }

/** 2026-12-20 阶段 7：配置热重载时清掉本模块缓存的 cfg（下次调用重新 load） */
function resetCfgCache() { _cfg = null; }

module.exports = { cfg, withWriteTx, now, logOperation, err, resetCfgCache };
