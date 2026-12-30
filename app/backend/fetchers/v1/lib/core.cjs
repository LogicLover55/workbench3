// P0 安全内核（零依赖）：统一错误码 / 守卫写 / 写前备份 / 运行日志
// 设计原则：只做"防错"，不改变任何已有解析逻辑；调用方按需接入，可单独回退
const fs = require("fs");
const path = require("path");

const DATA = path.join(__dirname, "..", "data");
const BACKUP_DIR = path.join(DATA, "backup");
const RUN_LOG = path.join(DATA, "fetch_run.jsonl");
const RUN_STATE = path.join(DATA, "fetch_state.json");

// ---------- 错误码（与文档一致） ----------
const CODES = {
  AUTH_EXPIRED: "登录态失效，需人工重新登录",
  PARAM_INVALID: "参数错误或无权限",
  RATE_LIMITED: "对方限流，需退避",
  EMPTY_UNEXPECTED: "预期有数据却返回 0 行",
  SHRINK_SUSPECT: "结果较上次大幅缩水，已拒绝覆盖",
  PARSE_FAILED: "返回结构无法解析（疑似改版）",
  UPSTREAM_5XX: "对方服务异常",
  WRITE_SKIPPED: "守卫拦截，未写入",
};

class ExtError extends Error {
  constructor(code, msg, extra) {
    super(msg || CODES[code] || code);
    this.name = "ExtError";
    this.code = code;
    this.extra = extra || null;
  }
}

const pad = (x) => String(x).padStart(2, "0");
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
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch (e) { return dft === undefined ? null : dft; }
}

function countRows(obj, rowsKey) {
  if (obj == null) return 0;
  if (Array.isArray(obj)) return obj.length;
  const k = rowsKey || "rows";
  if (Array.isArray(obj[k])) return obj[k].length;
  if (typeof obj.count === "number") return obj.count;
  if (typeof obj.total === "number") return obj.total;
  return 0;
}

function backupFile(file, keep) {
  if (!fs.existsSync(file)) return null;
  ensureDir(BACKUP_DIR);
  const dst = path.join(BACKUP_DIR, `${path.basename(file)}.${stamp()}.bak`);
  fs.copyFileSync(file, dst);
  // 只保留最近 N 份同名备份
  const prefix = `${path.basename(file)}.`;
  const olds = fs.readdirSync(BACKUP_DIR)
    .filter(n => n.startsWith(prefix) && n.endsWith(".bak"))
    .sort();
  const max = keep || 10;
  while (olds.length > max) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, olds.shift())); } catch (e) {}
  }
  return dst;
}

function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, file);
}

/**
 * 守卫写：空结果/大幅缩水拒绝覆盖；写前备份；原子替换
 * @param {string} file 目标文件
 * @param {any} obj 新内容
 * @param {object} opts { rowsKey, minRows, maxShrink, allowEmpty, force, keep, label }
 */
function writeJsonGuarded(file, obj, opts) {
  opts = opts || {};
  const rowsKey = opts.rowsKey || "rows";
  const prev = readJsonSafe(file, null);
  const cnt = typeof opts.count === "function" ? opts.count : (o) => countRows(o, rowsKey);
  const prevN = cnt(prev);
  const nextN = cnt(obj);
  const label = opts.label || path.basename(file);
  const force = !!opts.force || process.env.WB_FORCE === "1";

  if (!force) {
    if (nextN === 0 && prevN > 0 && !opts.allowEmpty)
      throw new ExtError("EMPTY_UNEXPECTED", `${label}：本次 0 行，上次 ${prevN} 行，已拒绝覆盖`, { prevN, nextN });
    if (typeof opts.minRows === "number" && nextN < opts.minRows)
      throw new ExtError("EMPTY_UNEXPECTED", `${label}：本次 ${nextN} 行 < 下限 ${opts.minRows}`, { prevN, nextN });
    const shrink = opts.maxShrink == null ? 0.5 : opts.maxShrink;
    if (prevN >= 20 && nextN < Math.ceil(prevN * shrink))
      throw new ExtError("SHRINK_SUSPECT", `${label}：本次 ${nextN} 行，较上次 ${prevN} 行缩水超过 ${Math.round((1 - shrink) * 100)}%，已拒绝覆盖`, { prevN, nextN });
  }

  const bak = prev == null ? null : backupFile(file, opts.keep);
  atomicWrite(file, JSON.stringify(obj, null, 1));
  return { backup: bak, prevRows: prevN, nextRows: nextN };
}

// ---------- 运行日志 ----------
function newRunId() {
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function logRun(rec) {
  ensureDir(DATA);
  const row = Object.assign({ at: nowLocal() }, rec);
  try { fs.appendFileSync(RUN_LOG, JSON.stringify(row) + "\n", "utf-8"); } catch (e) {}
  try {
    const st = readJsonSafe(RUN_STATE, {}) || {};
    st[rec.task || "unknown"] = {
      at: row.at, status: rec.status, code: rec.code || "",
      rows: rec.rows == null ? null : rec.rows, req: rec.req == null ? null : rec.req,
      ms: rec.ms == null ? null : rec.ms, msg: rec.msg || "",
    };
    atomicWrite(RUN_STATE, JSON.stringify(st, null, 1));
  } catch (e) {}
}

/** 包一层任务：统一计时/计数/错误输出，失败不吞异常 */
async function runTask(task, fn, meta) {
  const runId = newRunId();
  const t0 = Date.now();
  const ctx = { runId, task, req: 0, rows: 0, meta: meta || {} };
  try {
    const out = await fn(ctx);
    logRun({ runId, task, status: "ok", req: ctx.req, rows: ctx.rows, ms: Date.now() - t0, msg: (out && out.msg) || "" });
    return out;
  } catch (e) {
    const code = e instanceof ExtError ? e.code : "UPSTREAM_5XX";
    logRun({ runId, task, status: "fail", code, req: ctx.req, rows: ctx.rows, ms: Date.now() - t0, msg: String(e.message || e).slice(0, 500) });
    console.error(JSON.stringify({ ok: false, code, msg: String(e.message || e).slice(0, 500), task, runId }));
    process.exitCode = 1;
    return null;
  }
}

// ---------- 响应校验 ----------
/** 易税统一响应校验：RuoYi 的 code=200 为成功 */
function assertYsOk(resp, ctx) {
  if (resp == null || typeof resp !== "object")
    throw new ExtError("PARSE_FAILED", `易税${ctx || ""}：响应不是对象`);
  const c = resp.code;
  if (c == null) return resp;                       // 少数接口不带 code
  if (Number(c) === 200) return resp;
  const msg = String(resp.msg || resp.message || "");
  if (Number(c) === 401 || /令牌|登录|认证|token/i.test(msg))
    throw new ExtError("AUTH_EXPIRED", `易税${ctx || ""}：${msg || "登录态失效"}`);
  if (Number(c) === 429 || /频繁|限流|too many/i.test(msg))
    throw new ExtError("RATE_LIMITED", `易税${ctx || ""}：${msg || "请求过于频繁"}`);
  throw new ExtError("UPSTREAM_5XX", `易税${ctx || ""}：code=${c} ${msg}`.trim());
}

/** OA 列表页校验：无 fdId 且像登录页 → 会话失效 */
function assertOaList(html, ctx) {
  const h = String(html || "");
  if (!h) throw new ExtError("PARSE_FAILED", `OA${ctx || ""}：空响应`);
  if (/kmss_href="[^"]*fdId=/.test(h)) return h;
  if (/anonym\.jsp|name=["']?loginForm|用户登录|passport|login\.do/i.test(h))
    throw new ExtError("AUTH_EXPIRED", `OA${ctx || ""}：会话失效（返回登录页）`);
  throw new ExtError("PARSE_FAILED", `OA${ctx || ""}：未找到单据行，疑似页面结构变更`);
}

/** OA 详情页校验 */
function assertOaView(html, ctx) {
  const h = String(html || "");
  if (/extendDataFormInfo|xformflag|name="fdNumber"/.test(h)) return h;
  if (/anonym\.jsp|name=["']?loginForm|用户登录|passport/i.test(h))
    throw new ExtError("AUTH_EXPIRED", `OA${ctx || ""}：会话失效（详情返回登录页）`);
  throw new ExtError("PARSE_FAILED", `OA${ctx || ""}：详情页无表单字段`);
}

/** 限流重试（只对幂等读使用） */
async function retryRateLimited(fn, times, waitMs) {
  const max = times == null ? 2 : times;
  let last;
  for (let i = 0; i <= max; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (!(e instanceof ExtError) || e.code !== "RATE_LIMITED" || i === max) throw e;
      await new Promise(r => setTimeout(r, waitMs || 6000));
    }
  }
  throw last;
}

module.exports = {
  CODES, ExtError, DATA, BACKUP_DIR,
  nowLocal, stamp, ensureDir, readJsonSafe, countRows,
  backupFile, atomicWrite, writeJsonGuarded,
  newRunId, logRun, runTask,
  assertYsOk, assertOaList, assertOaView, retryRateLimited,
};
