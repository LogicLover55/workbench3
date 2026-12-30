'use strict';
/**
 * 3.0 原生数据目录常量（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/paths.js（2.1 虚拟根 R21 的只读映射表）。
 * 现在直接指向 3.0 自己的真实目录，不再有虚拟根与路径映射。
 */
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..', '..', '..', '..');        // app/
const DATA = path.join(APP_ROOT, 'data');
const SNAPSHOT = path.join(DATA, 'v21_snapshot');                        // 2.1 数据只读快照
const OA_DATA = path.join(DATA, 'oa');                                   // 3.0 原生 OA 数据
const CONFIG = path.join(APP_ROOT, 'config');
const V1_DATA = path.join(APP_ROOT, 'backend', 'fetchers', 'v1', 'data');
const RUNTIME_SKILLS = path.resolve(APP_ROOT, '..', 'runtime', 'skills');
/** 2.1 工具目录在 3.0 不存在（只读查询层不调用外部脚本）；保留常量用于 existsSync 判定 */
const V21_TOOLS = path.join(DATA, 'v21root', 'tools');

/** 快照目录内相对路径（兼容历史记录里的 "data/xxx" 前缀） */
function snapshotPath(rel) {
  return path.join(SNAPSHOT, String(rel || '').replace(/^data[\\/]/, ''));
}

module.exports = { APP_ROOT, DATA, SNAPSHOT, OA_DATA, CONFIG, V1_DATA, RUNTIME_SKILLS, V21_TOOLS, snapshotPath };
