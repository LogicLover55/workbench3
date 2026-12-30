'use strict';
/**
 * 3.0 原生只读数据库适配（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/db.js。
 * 读：经 rt().legacyRepo（2.1 表名 → v3_ 视图映射 + 只允许 SELECT 的守卫）；
 * 写：一律抛 ReadOnlyViolation（3.0 的写入统一在 localwrite/*）。
 */
const { rt } = require('../_runtime');
const { VIEW_OF, ReadOnlyViolation } = require('../../../repo/readRepo');
const P = require('./paths');

const deny = (what) => () => { throw new ReadOnlyViolation(`3.0 只读查询层：拒绝 db.${what}`); };

module.exports = {
  ROOT: P.APP_ROOT,
  get DB_FILE() { return rt().db.file; },
  open() { return rt().db; },
  db() { return rt().db; },
  close() { /* 连接由 _runtime 管理 */ },
  tx: deny('tx'),
  run: deny('run'),
  exec: deny('exec'),
  get(sql, params = []) { return rt().legacyRepo.get(sql, params); },
  all(sql, params = []) { return rt().legacyRepo.all(sql, params); },
  tableExists(name) {
    const v = VIEW_OF[String(name)];
    if (!v) return false;
    return !!rt().repo.get("SELECT name FROM sqlite_master WHERE type='view' AND name=?", [v]);
  },
  count(table) {
    if (!VIEW_OF[String(table)]) throw new Error(`未登记的表：${table}`);
    const r = rt().legacyRepo.get(`SELECT COUNT(*) AS c FROM ${String(table)}`);
    return r ? Number(r.c) : 0;
  },
};
