'use strict';
/**
 * 自包含路径解析（2026-12-17 迁移到 <本地路径>）
 *
 * 目标：整个「财务工作台」目录可整体搬移 / 封装，运行时不依赖用户目录（~/.workbuddy）
 * 或工作区外的任何文件。所有外部依赖副本统一放在 <根>/runtime 下：
 *   runtime/skills/<技能名>/scripts/...   原 ~/.workbuddy/skills/... 的脚本副本
 *   runtime/python/...                    原 ~/.workbuddy/binaries/python 的副本（venv）
 * v1 抓取脚本副本在 app/backend/fetchers/v1；OA 抓取已原生化（app/backend/fetchers/oa）。
 * 解析顺序统一为：环境变量 → 目录内副本。
 */
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..', '..');   // app/
const ROOT = path.resolve(APP, '..');              // 财务工作台/
const RUNTIME = path.join(ROOT, 'runtime');

const exists = p => { try { return !!p && fs.existsSync(p); } catch (e) { return false; } };

function firstExisting(cands, probe) {
  const ok = probe || exists;
  for (const c of cands) { if (c && ok(c)) return c; }
  return null;
}

/** 技能脚本目录（…/<name>/scripts）：env → runtime/skills/<name>/scripts（不再引用目录外文件） */
function skillScripts(name, envVal) {
  const cands = [
    envVal,
    path.join(RUNTIME, 'skills', name, 'scripts'),
  ].filter(Boolean);
  return firstExisting(cands) || cands[0];
}

/** ncc_api 目录（以含 session.js 为准）：env → runtime → app/vendor 副本 */
function nccApiDir(envVal) {
  const cands = [
    envVal,
    path.join(RUNTIME, 'skills', 'ncc-voucher-entry', 'scripts', 'ncc_api'),
    path.join(APP, 'vendor', 'skills', 'ncc-voucher-entry', 'ncc_api'),
  ].filter(Boolean);
  return firstExisting(cands, d => exists(path.join(d, 'session.js'))) || cands[0];
}

/** Python 解释器候选（带 fitz 的 venv 优先）：env → runtime venv → PATH */
function pythonCandidates(envVal) {
  return [
    envVal,
    path.join(RUNTIME, 'python', 'envs', 'default', 'Scripts', 'python.exe'),
    'python', 'python3',
  ].filter(Boolean);
}

/** v1 工作台脚本目录：env → app/backend/fetchers/v1（P0.5 已迁入，3.0 只用目录内副本） */
function v1WorkbenchDir(envVal) {
  const cands = [
    envVal,
    path.join(APP, 'backend', 'fetchers', 'v1'),
  ].filter(Boolean);
  return firstExisting(cands) || cands[0];
}

module.exports = { APP, ROOT, RUNTIME, skillScripts, nccApiDir, pythonCandidates, v1WorkbenchDir };
