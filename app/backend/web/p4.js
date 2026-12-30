'use strict';
/**
 * P4 Web 层（与 P3 的 /api 分发解耦，server.js 只需两行挂钩）：
 *   1. 静态文件：frontend/dist（有 index.html 时）否则 frontend/；路径穿越防护、MIME 白名单、隐藏文件拒绝
 *   2. index.html 注入 <meta name="wb3-token">（仅 Host 为 127.0.0.1 / localhost）
 *   3. P4 新增只读接口：GET /api/meta/labels、GET /api/meta/endpoints、GET /api/v3/*（需 x-wb3-token）
 *   其余 /api/* 返回 false，交回 P3 dispatch（2.1 同 URL 接口、非 GET 网关 403 都在那里）。
 *   4. 2026-12-02 新增：P5 网关真正提交的 POST 路由（gwApi 登记的写路径），其余非 GET 仍然拒绝。
 */
const fs = require('fs');
const path = require('path');
const { buildLabels } = require('../app/metaLabels');
const printTickets = require('../app/printTickets');
const { createApi } = require('../api/p4/aggregates');
const { createGatewayApi } = require('../api/p5/gateway');   // P5：外部写网关（dry-run 预览 + 2026-12-02 新增真正提交）
const { createRealAdapters } = require('../gateway/adapters');

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/** 读请求体（JSON），POST 提交路由专用：server.js 的 readBody 发生在 p4.handle 之后，顺序对不上，这里自己读一次 */
function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise(resolve => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size <= limit) chunks.push(c); });
    req.on('end', () => { try { const s = Buffer.concat(chunks).toString('utf8'); resolve(s.trim() ? JSON.parse(s) : {}); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
};
// P4 二次修订（11-26 11:45）：本地字体（frontend/vendor/fonts，中文 woff2 每个约 1.1MB）长缓存 + ETag，避免每次打开都重下；其余静态文件仍 no-store
const FONT_EXT = new Set(['.woff2', '.woff', '.ttf']);
const FONT_CACHE = 'public, max-age=31536000, immutable';
// vue.esm-browser 运行时编译模板需要 unsafe-eval；不允许任何外部来源
const CSP = "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function staticRoot(root) {
  const dist = path.resolve(root, 'frontend', 'dist');
  if (fs.existsSync(path.join(dist, 'index.html'))) return dist;
  return path.resolve(root, 'frontend');
}

/** URL 路径 → 静态根下绝对路径；穿越/隐藏文件/非法字符 → null */
function resolveStatic(root, pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { return null; }
  if (p.includes('\0') || p.includes('\\')) return null;
  if (p === '/' || p === '') p = '/index.html';
  const segs = p.split('/').filter(Boolean);
  if (!segs.length) return null;
  if (segs.some(s => s === '..' || s === '.' || s.startsWith('.') || /[:*?"<>|]/.test(s))) return null;
  const abs = path.resolve(root, ...segs);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function injectToken(html, token, host) {
  const v = LOCAL_HOSTS.has(host) ? escAttr(token) : '';
  return html.replace(/<meta\s+name="wb3-token"\s+content="[^"]*"\s*\/?>/i, `<meta name="wb3-token" content="${v}">`);
}

function p3GetPaths() {
  try { return require('../api/routes').COMPILED.filter(r => r.method === 'GET').map(r => 'GET ' + r.path); } catch (e) { return []; }
}

/**
 * @param {object} cfg 已校验配置
 * @param {object} db  只读数据库（server 已打开）
 * @param {string} token 本机 token
 * @param {{store?:object}} opt store：网关真正提交用的可写连接封装（2026-12-02 新增，可选）
 * @returns {{ handle(req, res, url): boolean, root: string }}
 */
function attach(cfg, db, token, opt = {}) {
  const root = staticRoot(cfg.root);
  const labels = buildLabels(cfg);
  const api = createApi(cfg, db);
  // 2026-12-02：真实适配器只在 store 存在（即 externalWrite 为 live）时才创建，否则维持 undefined——
  // createGateway 内部在 adapters 未传时默认用 dry-run（liveAllowed() 的双重保险之一，防止"配置开了就意外真写"）。
  const adapters = opt.gateway ? undefined : (opt.store ? createRealAdapters(cfg) : undefined);
  // 2026-12-02 P7：server.js 已创建唯一网关实例时直接复用（避免同进程两个网关、两套 outbox 视图）
  const gwApi = createGatewayApi(cfg, db, { store: opt.store, adapters, gateway: opt.gateway });
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(obj)); };

  function serveStatic(req, res, url, host) {
    const abs = resolveStatic(root, url.pathname);
    const ext = abs ? path.extname(abs).toLowerCase() : '';
    if (!abs || !MIME[ext]) { json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }); return true; }
    let st;
    try { st = fs.statSync(abs); } catch (e) { st = null; }
    if (!st || !st.isFile()) { json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }); return true; }
    const headers = { 'content-type': MIME[ext], 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    if (FONT_EXT.has(ext)) {
      const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      headers['cache-control'] = FONT_CACHE; headers.etag = etag; headers['last-modified'] = st.mtime.toUTCString();
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return true; }
      const fb = fs.readFileSync(abs); headers['content-length'] = fb.length;
      res.writeHead(200, headers); res.end(req.method === 'HEAD' ? undefined : fb); return true;
    }
    let body = fs.readFileSync(abs);
    if (ext === '.html') {
      body = Buffer.from(injectToken(body.toString('utf8'), token, host), 'utf8');
      headers['cache-control'] = 'no-store';
      headers['content-security-policy'] = CSP;
      headers['x-frame-options'] = 'DENY';
    } else headers['cache-control'] = 'no-store';   // 本机小文件：不缓存，避免更新后浏览器沿用旧 ES 模块
    headers['content-length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  function servePrintFile(req, res, url) {
    const ticket = url.pathname.slice('/print-file/'.length);
    const f = /^[0-9a-f]{32}$/.test(ticket) ? printTickets.get(ticket) : null;
    if (!f) { json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '打印链接已过期或不存在，请回到工作台重新点击打印' } }); return true; }
    const headers = {
      'content-type': 'application/pdf',
      'content-length': f.buffer.length,
      'content-disposition': `inline; filename="print.pdf"; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : f.buffer);
    return true;
  }

  function handle(req, res, url) {
    const host = (req.headers.host || '').split(':')[0];
    if (!LOCAL_HOSTS.has(host)) return false;            // 交回 server（统一 403）
    const p = url.pathname;
    const isApi = p === '/api' || p.startsWith('/api/');
    if (!isApi) {
      // 2026-12-25：审批视图打印票据（PDF 查看器直接打开，不经 /api，靠随机票据鉴权）
      if (p.startsWith('/print-file/') && (req.method === 'GET' || req.method === 'HEAD')) return servePrintFile(req, res, url);
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url, host);
      return false;                                        // 非 GET 交回 server/网关
    }
    const mine = p === '/api/meta/labels' || p === '/api/meta/endpoints' || api.has(p) || gwApi.has(p) || (gwApi.hasWrite && gwApi.hasWrite(p));   // 只接管 P4/P5 登记的路径，其余（含 P3 的 POST /api/v3/recalc）交回 P3
    if (!mine) return false;
    if (req.headers[cfg.app.auth.header] !== token) { json(res, 401, { ok: false, error: { code: 'AUTH_REQUIRED', message: 'token required' } }); return true; }
    // 2026-12-02：P5 网关自己的提交路由（gwApi 登记的 POST）放行，交给 gwApi.handleWrite 做真正的写权限/状态校验；
    // 其余未登记的非 GET 仍然拒绝（P4 本层只处理 P4/P5 挂的这几个路径，不代表全部接口已开放写）。
    // 2026-12-03：错误文案原来写死"并行期只读""写权归 2.1"，和实际 externalWrite.owner（现在是
    // 3.0）脱节，不管谁是 owner 字面意思都没变过。改成只描述"这个路径本身没有登记写路由"，不再
    // 暗示写权在别处。
    if (req.method !== 'GET' && !(gwApi.hasWrite && gwApi.hasWrite(p))) { json(res, 403, { ok: false, error: { code: 'READ_ONLY', message: `${req.method} ${p} 未登记为可写路由，本接口不提供写入` } }); return true; }
    try {
      if (p === '/api/meta/labels') { json(res, 200, { ok: true, data: labels }); return true; }
      if (p === '/api/meta/endpoints') { json(res, 200, { ok: true, data: { items: [...new Set(['GET /api/meta/labels', 'GET /api/meta/endpoints', ...p3GetPaths(), ...api.paths, ...gwApi.paths])] } }); return true; }
      if (req.method === 'POST' && gwApi.hasWrite && gwApi.hasWrite(p)) {
        readJsonBody(req).then(body => gwApi.handleWrite(p, url.searchParams, body))
          .then(o => json(res, o.status, o.body), e => json(res, 500, { ok: false, error: { code: 'INTERNAL', message: e.message } }));
        return true;
      }
      if (gwApi.has(p)) {
        gwApi.handle('GET', p, url.searchParams).then(o => json(res, o.status, o.body), e => json(res, 500, { ok: false, error: { code: 'INTERNAL', message: e.message } }));
        return true;
      }
      const out = api.handle('GET', p, url.searchParams);
      if (!out) return false;                              // 未登记的 /api/v3/* 交回 P3
      json(res, out.status, out.body);
    } catch (e) {
      json(res, 500, { ok: false, error: { code: 'INTERNAL', message: e.message } });
    }
    return true;
  }

  return { handle, root };
}

module.exports = { attach, resolveStatic, injectToken, staticRoot, MIME, CSP };
