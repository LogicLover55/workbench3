'use strict';
/**
 * 3.0 原生 OA 抓取的存储与校验工具（2026-12-17 Phase 2）
 *
 * 对应旧实现 legacy/v1_workbench/lib/core.cjs 中被 OA 抓取用到的部分：
 *   统一错误码 / 守卫写（空结果、大幅缩水拒绝覆盖）/ 写前备份 / 原子替换 / 运行日志 / 列表与详情页校验。
 * 数据目录：app/data/oa/（备份 app/data/oa/backup/，运行日志 fetch_run.jsonl + fetch_state.json）。
 */
const fs = require('node:fs');
const path = require('node:path');

const OA_DATA = process.env.WB3_OA_DATA || path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const BACKUP_DIR = path.join(OA_DATA, 'backup');
const RUN_LOG = path.join(OA_DATA, 'fetch_run.jsonl');
const RUN_STATE = path.join(OA_DATA, 'fetch_state.json');

const CODES = {
  AUTH_EXPIRED: '登录态失效，需人工重新登录',
  PARAM_INVALID: '参数错误或无权限',
  RATE_LIMITED: '对方限流，需退避',
  EMPTY_UNEXPECTED: '预期有数据却返回 0 行',
  SHRINK_SUSPECT: '结果较上次大幅缩水，已拒绝覆盖',
  PARSE_FAILED: '返回结构无法解析（疑似改版）',
  UPSTREAM_5XX: '对方服务异常',
  WRITE_SKIPPED: '守卫拦截，未写入',
};

class ExtError extends Error {
  constructor(code, msg, extra) {
    super(msg || CODES[code] || code);
    this.name = 'ExtError';
    this.code = code;
    this.extra = extra || null;
  }
}

const pad = (x) => String(x).padStart(2, '0');
function nowLocal(d) {
  d = d || new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function stamp(d) {
  d = d || new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function ensureDir(d) { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); }

function readJsonSafe(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { return dft === undefined ? null : dft; }
}

function countRows(obj, rowsKey) {
  if (obj == null) return 0;
  if (Array.isArray(obj)) return obj.length;
  const k = rowsKey || 'rows';
  if (Array.isArray(obj[k])) return obj[k].length;
  if (typeof obj.count === 'number') return obj.count;
  if (typeof obj.total === 'number') return obj.total;
  return 0;
}

function backupFile(file, keep, backupDir) {
  if (!fs.existsSync(file)) return null;
  const dir = backupDir || BACKUP_DIR;
  ensureDir(dir);
  const dst = path.join(dir, `${path.basename(file)}.${stamp()}.bak`);
  fs.copyFileSync(file, dst);
  const prefix = `${path.basename(file)}.`;
  const olds = fs.readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.bak')).sort();
  const max = keep || 10;
  while (olds.length > max) {
    try { fs.unlinkSync(path.join(dir, olds.shift())); } catch (e) { /* ignore */ }
  }
  return dst;
}

function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
}

/**
 * 守卫写：空结果 / 大幅缩水拒绝覆盖；写前备份；原子替换
 * @param {string} file 目标文件
 * @param {any} obj 新内容
 * @param {object} opts { rowsKey, minRows, maxShrink, allowEmpty, force, keep, label, backupDir }
 */
function writeJsonGuarded(file, obj, opts) {
  opts = opts || {};
  const rowsKey = opts.rowsKey || 'rows';
  const prev = readJsonSafe(file, null);
  const cnt = typeof opts.count === 'function' ? opts.count : (o) => countRows(o, rowsKey);
  const prevN = cnt(prev);
  const nextN = cnt(obj);
  const label = opts.label || path.basename(file);
  const force = !!opts.force || process.env.WB_FORCE === '1';

  if (!force) {
    if (nextN === 0 && prevN > 0 && !opts.allowEmpty) {
      throw new ExtError('EMPTY_UNEXPECTED', `${label}：本次 0 行，上次 ${prevN} 行，已拒绝覆盖`, { prevN, nextN });
    }
    if (typeof opts.minRows === 'number' && nextN < opts.minRows) {
      throw new ExtError('EMPTY_UNEXPECTED', `${label}：本次 ${nextN} 行 < 下限 ${opts.minRows}`, { prevN, nextN });
    }
    const shrink = opts.maxShrink == null ? 0.5 : opts.maxShrink;
    if (prevN >= 20 && nextN < Math.ceil(prevN * shrink)) {
      throw new ExtError('SHRINK_SUSPECT', `${label}：本次 ${nextN} 行，较上次 ${prevN} 行缩水超过 ${Math.round((1 - shrink) * 100)}%，已拒绝覆盖`, { prevN, nextN });
    }
  }

  const bak = prev == null ? null : backupFile(file, opts.keep, opts.backupDir);
  atomicWrite(file, JSON.stringify(obj, null, 1));
  return { backup: bak, prevRows: prevN, nextRows: nextN };
}

function logRun(rec) {
  ensureDir(OA_DATA);
  const row = Object.assign({ at: nowLocal() }, rec);
  try { fs.appendFileSync(RUN_LOG, JSON.stringify(row) + '\n', 'utf-8'); } catch (e) { /* ignore */ }
  try {
    const st = readJsonSafe(RUN_STATE, {}) || {};
    st[rec.task || 'unknown'] = {
      at: row.at, status: rec.status, code: rec.code || '',
      rows: rec.rows == null ? null : rec.rows, req: rec.req == null ? null : rec.req,
      ms: rec.ms == null ? null : rec.ms, msg: rec.msg || '',
    };
    atomicWrite(RUN_STATE, JSON.stringify(st, null, 1));
  } catch (e) { /* ignore */ }
}

/** OA 列表页校验：无 fdId 且像登录页 → 会话失效 */
function assertOaList(html, ctx) {
  const h = String(html || '');
  if (!h) throw new ExtError('PARSE_FAILED', `OA${ctx || ''}：空响应`);
  if (/kmss_href="[^"]*fdId=/.test(h)) return h;
  if (/anonym\.jsp|name=["']?loginForm|用户登录|passport|login\.do/i.test(h)) {
    throw new ExtError('AUTH_EXPIRED', `OA${ctx || ''}：会话失效（返回登录页）`);
  }
  throw new ExtError('PARSE_FAILED', `OA${ctx || ''}：未找到单据行，疑似页面结构变更`);
}

/** OA 详情页校验 */
function assertOaView(html, ctx) {
  const h = String(html || '');
  if (/extendDataFormInfo|xformflag|name="fdNumber"/.test(h)) return h;
  if (/anonym\.jsp|name=["']?loginForm|用户登录|passport/i.test(h)) {
    throw new ExtError('AUTH_EXPIRED', `OA${ctx || ''}：会话失效（详情返回登录页）`);
  }
  throw new ExtError('PARSE_FAILED', `OA${ctx || ''}：详情页无表单字段`);
}

module.exports = {
  OA_DATA, BACKUP_DIR, RUN_LOG, RUN_STATE, CODES, ExtError,
  nowLocal, stamp, ensureDir, readJsonSafe, countRows,
  backupFile, atomicWrite, writeJsonGuarded, logRun, assertOaList, assertOaView,
};
