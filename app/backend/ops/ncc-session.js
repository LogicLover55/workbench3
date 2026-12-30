'use strict';
/**
 * 本机运维通道 · NCC 会话（2026-12-02）
 *
 * 性质：**本机运维动作**，既不是本地库写（localwrite/*），也不是外部业务写（gateway/*）——
 * 它读本机调试 Chrome 的 Cookie + cowboy 密钥，覆盖一个被全机 ncc_api 脚本共享的 JSON 文件。
 *
 * 因此**不能挂 externalWrite 网关**：闸门关闭时会被 403，而"打不开会话"恰恰是闸门要有用武之地的前提，
 * 会形成循环依赖。dispatch.js 里在 writeDenied 之前专项截获，不依赖 gateway/ 任何模块。
 *
 * 与 2.1 services/nccSessionService.js 的刻意差异（均已写入 reports/ncc_session_refresh_实现报告_20261202.md）：
 *   1. spawnSync → 异步 spawn：3.0 是单进程 HTTP 服务，同步 spawn 会阻塞事件循环（2.1 的 180s 超时足以挂死整站）
 *   2. 超时 180s → 30s（页面按钮场景）
 *   3. 失败返回结构化 {ok:false}，不抛异常
 *   4. 新增进程级互斥，避免连点开出多个 CDP 会话
 *   5. API_DIR 显式解析（env > 用户目录 > 项目 vendor 副本），不再依赖单一默认值
 *
 * API_DIR 解析的重要事实（2026-12-02 实测，与实施任务书 §0.2 的前提不同）：
 *   任务书称 `~/.workbuddy` 整个目录不存在、只有 vendor 可用；本机实测**两者都存在**：
 *     - <本地路径>   ← session.js + ncc_session.json（2026-11-30 09:33）
 *     - app\vendor\skills\ncc-voucher-entry\ncc_api\                        ← 只有 session.js，**没有 ncc_session.json**
 *   会话文件是跨进程共享的（v1 抓取脚本 backend/fetchers/v1/ncc_query.js:37 直接读用户目录那份），
 *   若强行走 vendor，会把新会话写到另一个文件，导致 v1 链路读不到新会话。
 *   所以顺序是"用户目录优先、vendor 兜底"，见 resolveApiDir()。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const STALE_HOURS = 8;                 // 与 2.1 nccSessionService.STALE_HOURS 一致
const DEFAULT_TIMEOUT_MS = 30000;      // 2.1 是 180000（命令行场景）
const LOG_TAIL = 1200;
const { defaultBook } = require('../domain/rules/bookScope');

let _running = null;                   // 进程级互斥：正在跑的那一次

function cfgRoot() {
  try { return require('../app/config').load().root; } catch (e) { return path.resolve(__dirname, '..', '..'); }
}

/**
 * 解析 ncc_api 目录。顺序：
 *   1) process.env.NCC_API_DIR（显式覆盖，最高优先）
 *   2) 用户目录 ~/.workbuddy/skills/ncc-voucher-entry/scripts/ncc_api（真实共享会话文件所在）
 *   3) 项目内 vendor 副本 app/vendor/skills/ncc-voucher-entry/ncc_api（打包/换机兜底）
 * 判定标准是"该目录下有可执行的 session.js"，不是"目录存在"。
 */
function resolveApiDir() {
  const cands = [];
  if (process.env.NCC_API_DIR) cands.push({ dir: process.env.NCC_API_DIR, source: 'env' });
  cands.push({ dir: path.join(require('../lib/selfpaths').RUNTIME, 'skills', 'ncc-voucher-entry', 'scripts', 'ncc_api'), source: 'runtime' });
  cands.push({ dir: path.join(cfgRoot(), 'vendor', 'skills', 'ncc-voucher-entry', 'ncc_api'), source: 'vendor' });
  for (const c of cands) {
    try { if (fs.existsSync(path.join(c.dir, 'session.js'))) return c; } catch (e) { /* ignore */ }
  }
  return cands[0];
}

const NOTE = '会话由本机调试 Chrome 经 CDP 借出，ncc_api 下所有脚本共享同一文件';

/** 会话文件现状（只读；不做可用性判断，NCC 真实可用性只有发一次请求才知道） */
function sessionInfo() {
  const { dir, source } = resolveApiDir();
  const file = path.join(dir, 'ncc_session.json');
  let out;
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ageMin = s.ts ? Math.round((Date.now() - s.ts) / 60000) : null;
    out = {
      exists: true, ts: s.ts || null, ageMin,
      stale: ageMin == null ? true : ageMin > STALE_HOURS * 60,
      tab: s.tab || null, path: file, apiDir: dir, apiDirSource: source, note: NOTE,
    };
  } catch (e) {
    out = {
      exists: false, ts: null, ageMin: null, stale: true, tab: null,
      path: file, apiDir: dir, apiDirSource: source, note: NOTE, error: e.message,
    };
  }
  return out;
}

function pkOf(book) {
  try {
    const b = require('../app/config').load().books || {};
    const list = b.books || b || [];
    const hit = list.find(x => x.key === book);
    return (hit && hit.pk) || '';
  } catch (e) { return ''; }
}

/**
 * 重借会话。**不抛异常**：失败是常态（Chrome 没开、NCC 未登录），返回 {ok:false, log}。
 * @param {{book?:string, timeoutMs?:number}} opt
 */
function refresh(opt = {}) {
  let book = opt.book;
  if (!book) {
    try { book = defaultBook(require('../app/config').load().books); }
    catch (e) { return Promise.resolve({ ok: false, ms: 0, reason: e.message }); }
    if (!book) return Promise.resolve({ ok: false, ms: 0, reason: '没有启用的默认账簿' });
  }
  const timeoutMs = Number(opt.timeoutMs) > 0 ? Number(opt.timeoutMs) : DEFAULT_TIMEOUT_MS;

  if (_running) {
    return Promise.resolve({
      ok: false, ms: 0, reason: '正在重借中', log: '上一次重借尚未结束，已跳过本次（避免并发开多个 CDP 会话）',
      info: sessionInfo(), book, timeoutMs,
    });
  }

  const { dir, source } = resolveApiDir();
  const script = path.join(dir, 'session.js');
  if (!fs.existsSync(script)) {
    return Promise.resolve({
      ok: false, ms: 0, log: `找不到会话脚本：${script}（apiDirSource=${source}，可用 NCC_API_DIR 环境变量指定）`,
      info: sessionInfo(), book, timeoutMs, apiDir: dir,
    });
  }

  const pk = pkOf(book);
  const args = [script];
  if (pk) args.push('--pk', pk);
  const t0 = Date.now();

  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    let timer = null;
    const finish = (payload) => {
      if (done) return;
      done = true;
      _running = null;
      if (timer) clearTimeout(timer);
      resolve(Object.assign({ ms: Date.now() - t0, info: sessionInfo(), book, apiDir: dir, apiDirSource: source, timeoutMs }, payload));
    };

    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: dir, windowsHide: true,
        env: Object.assign({}, process.env, { NCC_API_DIR: dir }),
      });
    } catch (e) {
      finish({ ok: false, log: `启动会话脚本失败：${e.message}` });
      return;
    }
    _running = { pid: child.pid, startedAt: t0 };

    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      finish({ ok: false, log: `${String(buf).slice(-LOG_TAIL)}\n[超时 ${timeoutMs}ms 已终止]` });
    }, timeoutMs);

    const onData = (d) => { buf += String(d); if (buf.length > 20000) buf = buf.slice(-20000); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => finish({ ok: false, log: `会话脚本进程错误：${e.message}` }));
    child.on('close', (code) => {
      const log = String(buf).trim().slice(-LOG_TAIL);
      finish({ ok: code === 0, code, log: log || '(无输出)' });
    });
  });
}

module.exports = { sessionInfo, refresh, resolveApiDir, pkOf, NOTE, STALE_HOURS, DEFAULT_TIMEOUT_MS };
