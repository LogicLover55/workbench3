'use strict';
/**
 * 3.0 原生 OA 抓取底座（2026-12-17 原生化改造 Phase 1）
 *
 * 职责只有两件：
 *   1) 借本机调试 Chrome（CDP 9222）里 OA 的登录 cookie（Network.getCookies，HttpOnly 也能取到）；
 *   2) 带 cookie 直连 OA 域名发 GET / POST（只读抓取，不写 OA）。
 *
 * 为什么不用页面内 fetch：受 CORS / 当前标签上下文影响，打错标签就 Failed to fetch；
 * 直连 OA 域名最稳，也不依赖"当前激活的标签页"。
 */
const http = require('node:http');

const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const OA_HOST = 'www.oa.example.com';
const UA = 'Mozilla/5.0';

/** GET http://127.0.0.1:9222<pathname>（/json 等调试接口） */
function cdpJson(pathname, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: CDP_HOST, port: CDP_PORT, path: pathname, timeout: timeoutMs }, (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('CDP 返回非 JSON：' + String(d).slice(0, 120))); } });
    });
    req.on('timeout', () => req.destroy(new Error(`CDP ${CDP_PORT} 超时（${timeoutMs}ms）`)));
    req.on('error', (e) => reject(new Error(`CDP ${CDP_PORT} 连不上：${e.message}（需要本机 Chrome 以 --remote-debugging-port=9222 启动）`)));
  });
}

/** 从调试 Chrome 借 OA 的 cookie 请求头（优先 OA 标签页，没有则任取一个 page 标签） */
async function getOaCookie({ timeoutMs = 10000 } = {}) {
  const tabs = await cdpJson('/json', timeoutMs);
  const pages = (Array.isArray(tabs) ? tabs : []).filter((t) => t.type === 'page');
  const page = pages.find((t) => String(t.url || '').includes(OA_HOST)) || pages[0];
  if (!page) throw new Error('Chrome 没有可用标签页（是不是没启动？）');
  if (!page.webSocketDebuggerUrl) throw new Error('调试标签页缺少 webSocketDebuggerUrl');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.close(); } catch (e) { /* ignore */ } reject(new Error('CDP WebSocket 连接超时')); }, timeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); };
  });
  let id = 0;
  const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (method, params) => new Promise((resolve) => { const i = ++id; pend.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  try {
    await send('Network.enable');
    const c = await send('Network.getCookies', { urls: [`http://${OA_HOST}/`] });
    const list = (c && c.result && c.result.cookies) || [];
    if (!list.length) throw new Error('没拿到 OA cookie —— Chrome 里可能没登录 OA');
    return list.map((x) => `${x.name}=${x.value}`).join('; ');
  } finally { try { ws.close(); } catch (e) { /* ignore */ } }
}

function request({ method = 'GET', path: pathUrl, body = null, cookie = '', timeoutMs = 30000, headers = {} }) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({ 'User-Agent': UA, Cookie: cookie }, headers);
    if (body != null) h['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({ hostname: OA_HOST, port: 80, path: pathUrl, method, headers: h, timeout: timeoutMs }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error(`OA 请求超时（${timeoutMs}ms）：${String(pathUrl).slice(0, 80)}`)));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

const oaGet = (pathUrl, cookie, opt = {}) => request({ method: 'GET', path: pathUrl, cookie, ...opt });
const oaPost = (pathUrl, body, cookie, opt = {}) => request({
  method: 'POST', path: pathUrl, body, cookie,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
  ...opt,
});

/**
 * 打开一个 OA 页面 CDP 会话（Runtime.evaluate 用；调用方负责 close）。
 * 用于必须在 OA 页面上下文执行的场景：页面内 fetch（已办列表）与隐藏 iframe 渲染（表单解析）。
 * evaluate() 返回 CDP 的 result 对象：{ result: { type, value } }（与旧脚本 ws send 的返回一致）。
 */
async function openOaPage({ timeoutMs = 10000 } = {}) {
  const tabs = await cdpJson('/json', timeoutMs);
  const pages = (Array.isArray(tabs) ? tabs : []).filter((t) => t.type === 'page');
  const page = pages.find((t) => String(t.url || '').includes(OA_HOST));
  if (!page) throw new Error('未找到 OA 标签页（请先在 Chrome 9222 打开并登录 OA）');
  if (!page.webSocketDebuggerUrl) throw new Error('调试标签页缺少 webSocketDebuggerUrl');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.close(); } catch (e) { /* ignore */ } reject(new Error('CDP WebSocket 连接超时')); }, timeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); };
  });
  let id = 0;
  const pend = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); p(m); } };
  const send = (method, params) => new Promise((resolve) => { const i = ++id; pend.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  return {
    async evaluate(expression, opt = {}) {
      const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: opt.timeoutMs || 30000 });
      return (m && m.result) || null;
    },
    send,
    close() { try { ws.close(); } catch (e) { /* ignore */ } },
  };
}

module.exports = { CDP_HOST, CDP_PORT, OA_HOST, cdpJson, getOaCookie, oaGet, oaPost, openOaPage };
