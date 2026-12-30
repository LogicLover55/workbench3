'use strict';
/**
 * 读模型运行时（P3）：一个进程一份只读连接 + 已校验配置。
 * - 连接来自 repo/db.js#open（默认只读；WB3_DB 可指向别的测试库，生产库 wb21.db 永远只读）
 * - native：3.0 原生查询（直接写 v3_ 视图名，经守卫）
 * - legacy：2.1 只读移植层（SQL 先映射到 v3_ 视图，再经守卫）
 */
const path = require('path');
const { load } = require('../config');
const dbm = require('../../repo/db');
const readRepo = require('../../repo/readRepo');

let RT = null;

function init(opt = {}) {
  const cfg = opt.cfg || load();
  const db = opt.db || dbm.open(cfg);
  if (!db.readOnlyMode && !opt.allowWritable) throw new Error('读模型只接受只读连接（repo/db.js 默认只读）');
  RT = {
    cfg, R: cfg.rules, db,
    repo: readRepo.create(db),
    legacyRepo: readRepo.create(db, { mode: 'legacy' }),
    root: cfg.root,
    snapshotDir: path.join(cfg.root, 'data', 'v21_snapshot'),
    cache: new Map(),
    startedAt: new Date().toISOString(),
  };
  return RT;
}

function rt() { return RT || init(); }

/** 按库版本缓存（库没变就复用；只读连接下 data_version 只会因别的进程写库而变化） */
function cached(key, fn) {
  const r = rt();
  let ver;
  try { ver = r.repo.dataVersion(); } catch (e) { ver = 0; }
  const hit = r.cache.get(key);
  if (hit && hit.ver === ver) return hit.val;
  const val = fn();
  r.cache.set(key, { ver, val });
  return val;
}

function reset() { if (RT) RT.cache.clear(); }
/** 2026-12-20 阶段 7：新建账套后热重载配置（读模型连接不变，只换 cfg / 规则引用并清缓存） */
function reloadCfg() {
  const fresh = load({ fresh: true });
  if (RT) { RT.cfg = fresh; RT.R = fresh.rules; RT.cache.clear(); }
  return fresh;
}
function close() { if (RT) { try { RT.db.close(); } catch (e) { /* ignore */ } RT = null; } }

module.exports = { init, rt, cached, reset, reloadCfg, close };
