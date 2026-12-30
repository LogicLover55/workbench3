'use strict';
// 3.0 服务入口（8888）。P3：2.1 全部 GET 接口只读重写 + 非 GET 一律经网关 403；本机 Token（x-wb3-token）
// 2026-12-02：新增网关真正提交所需的可写连接 + store（见 createServer 里的 writeDb/store）。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { load } = require('./app/config');
const runtime = require('./app/queries/_runtime');
const { dispatch } = require('./api/dispatch');
const dbm = require('./repo/db');
const { createStore } = require('./gateway/store');

function ensureToken(cfg) {
  const f = path.resolve(cfg.root, cfg.app.auth.tokenFile);
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(24).toString('hex'));
  return fs.readFileSync(f, 'utf8').trim();
}

// 2026-12-17：上限 1MB → 16MB。前端上传发票允许 8MB PDF，base64 后约 10.7MB，
// 旧上限会把 JSON 截断 → JSON.parse 失败 → 静默变 {} → 闸门拿到空 body 误报 403「3.0 未接入该动作」。
const BODY_LIMIT = 16 * 1024 * 1024;
const TOO_LARGE = { __wbTooLarge: true };
function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve) => {
    let size = 0; let over = false; const chunks = [];
    req.on('data', c => { size += c.length; if (size <= limit) chunks.push(c); else over = true; });
    req.on('end', () => {
      if (over) return resolve(TOO_LARGE);
      try { const s = Buffer.concat(chunks).toString('utf8'); resolve(s.trim() ? JSON.parse(s) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function createServer(cfg, opt = {}) {
  const token = opt.token || ensureToken(cfg);
  const rt = runtime.init({ cfg, db: opt.db });
  const db = rt.db;
  // 2026-12-02：网关真正提交需要独立的可写连接（只读查询连接不能兼做写），与 _runtime 的只读连接分开，
  // 避免任何查询逻辑意外获得写权限。只在 externalWrite 为 live 且 enabled 时才开，其余情况 store 为 null
  // （P5 网关内部据此判定只能预览，不会"假装能写"）。opt.writeDb/opt.store 供测试注入。
  let store = opt.store || null;
  if (!store && cfg.app.externalWrite && cfg.app.externalWrite.enabled && cfg.app.externalWrite.mode === 'live') {
    const writeDb = opt.writeDb || dbm.open(cfg, { write: true });
    store = createStore(writeDb, { clock: { now: () => Date.now() } });
  }
  // 2026-12-02 P7：网关实例只创建一次，p4（/api/v3/gateway/submit）与 P7 业务路由共用同一个实例；
  // 同时登记到 gateway/runtime，供 dispatch→p7 业务路由调用（未初始化时 submit 抛 LIVE_DISABLED，不静默降级）。
  const gwRuntime = require('./gateway/runtime');
  let gateway = null;
  if (store) {
    const { createGateway } = require('./gateway');
    const { createRealAdapters } = require('./gateway/adapters');
    // 2026-12-09：写入成功后必须回写本地（NCC→草稿 entered+pk/号；易税→明细行状态/期间/号），
    // 否则页面永远显示"待写入/待回写/待验收"。
    const { applyLocalWrite } = require('./localwrite/yishui_apply');
    gateway = createGateway({ cfg, store, adapters: createRealAdapters(cfg), localApply: applyLocalWrite });
  }
  gwRuntime.set(gateway, store);
  const p4 = require('./web/p4').attach(cfg, db, token, { store, gateway });   // P4：静态页面 + token 注入 + /api/v3 只读聚合 + P5 写路由
  const started = new Date().toISOString();
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

  return http.createServer(async (req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    if (host !== '127.0.0.1' && host !== 'localhost') return send(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'host not allowed' } });
    const url = new URL(req.url, 'http://x');
    if (p4.handle(req, res, url)) return;   // P4：非 /api 静态与 P4/P5 接口（自带 token 校验），其余交回原分发
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();
    if (pathname !== '/api/health' && req.headers[cfg.app.auth.header] !== token) {
      return send(res, 401, { ok: false, error: { code: 'AUTH_REQUIRED', message: `token required（请求头 ${cfg.app.auth.header}）` } });
    }
    if (!pathname.startsWith('/api/')) return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '仅提供 /api/* 接口' } });
    const body = method === 'GET' ? {} : await readBody(req);
    if (body === TOO_LARGE) {
      return send(res, 413, { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: '请求体过大（上限 16MB；单个上传文件上限 8MB）' } });
    }
    const r = await dispatch({ method, pathname, query: Object.fromEntries(url.searchParams.entries()), body });
    if (r.binary) { res.writeHead(r.status, r.binary.headers); return res.end(r.binary.buffer); }
    if (pathname === '/api/health' && method === 'GET' && r.status === 200) {
      // P1 字段保留在顶层，2.1 结构在 data 里
      const t = db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n;
      Object.assign(r.body, { version: cfg.app.version, port: cfg.app.port, db: path.relative(cfg.root, db.file), dbReadOnly: db.readOnlyMode, tables: t,
        externalWrite: cfg.app.externalWrite, toleranceCents: cfg.app.thresholds.amountToleranceCents, facts: cfg.facts.length, started, gatewayWriteEnabled: !!store });
    }
    return send(res, r.status, r.body);
  });
}

if (require.main === module) {
  // 2026-12-09：沙箱污染自检（只在实际启动服务时生效，测试 import 不受影响）。
  // 从 本机助手/Agent 会话里被拉起时，进程会继承 NODE_OPTIONS 的 fs hook shim 和
  // 127.0.0.1:4017 代理，表现为「spawnSync 一律 exit 5 且零输出」「本机助手 退出后
  // OA/NCC/易税 外网全断」。宁可起不来，也不要静默进入坏死状态。
  // 逃生阀：WB3_ALLOW_SANDBOX=1（仅排障用）。
  const sandboxHits = [];
  if (/node-language-shim|sandbox-center-runtime-kit/i.test(String(process.env.NODE_OPTIONS || ''))) {
    sandboxHits.push('NODE_OPTIONS 含 sandbox shim');
  }
  const proxyEnv = String(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || '');
  if (/127\.0\.0\.1:4017/.test(proxyEnv)) sandboxHits.push('HTTP(S)_PROXY 指向 本机助手 代理 127.0.0.1:4017');
  if (sandboxHits.length && String(process.env.WB3_ALLOW_SANDBOX || '') !== '1') {
    console.error('[wb3] 启动被拒：检测到 本机助手 沙箱注入环境 —— ' + sandboxHits.join('；'));
    console.error('[wb3] 后果：服务内 spawnSync 子进程会全部 exit 5，且 本机助手 退出后外网全断。');
    console.error('[wb3] 正确起法：双击 bin\\start-clean.cmd，或让保活计划任务（keepalive.vbs）拉起。');
    console.error('[wb3] 排障时可设 WB3_ALLOW_SANDBOX=1 强行启动。');
    process.exit(3);
  }
  let cfg;
  try { cfg = load(); } catch (e) { console.error('[wb3] 启动失败：' + e.message); process.exit(2); }
  createServer(cfg).listen(cfg.app.port, cfg.app.host, () => console.log(`[wb3] listening http://${cfg.app.host}:${cfg.app.port}（P3 只读 API + P5 网关${cfg.app.externalWrite.enabled && cfg.app.externalWrite.mode === 'live' ? ' · 外部写已启用' : ''}）`));
  // 2026-12-07：常驻调度（读 job_def 按 cron 执行，见 backend/worker/）。
  // 每个 job 各自 spawn 子进程运行，本进程只做调度，不会被同步任务的 spawnSync 阻塞；
  // WB3_SCHEDULER=off 可一键关闭；启动失败只记日志，绝不影响 Web 服务。
  try {
    require('./worker/scheduler').start(cfg);
  } catch (e) {
    console.error('[wb3 scheduler] 启动失败：' + (e && e.message));
  }
}

module.exports = { createServer };
