'use strict';
/**
 * NCC 真实适配器（P6 切换前实测已验证的协议，2026-12-02 封装接入）。
 * 来源：workbench2/backend/lib/ncc/insert.js（真实报文骨架）+ tools/p6_ncc_delete_idempotency_test_v2.js
 *      （CDP 取会话 + AES-192-CTR 加解密协议，已用真实写入/删除测试验证过）。
 *
 * 会话管理：NCC 的加密密钥（cowboy）和 cookie 来自浏览器里已登录的 NCC 标签页（经 CDP 9222 读取），
 * 不是 Node 进程自己登录获得的——这是 F-150/NCC 参考文档确认过的机制：密钥在页面的 localStorage 里，
 * 必须借用一个真实打开、已登录的 NCC 标签页。F-037 裁决会话新鲜阈值为 1 小时，超过要求重新借会话。
 *
 * send(request, ctx)：request 来自 gateway/catalog.js 的 build()，形如
 *   { method:'POST', path:'/nccloud/gl/voucher/insert.do', busiaction, body }
 * readback(query, ctx)：query 来自 catalog.js 的 preRead/verifyQuery/resolveQuery，
 *   kind 为 voucherByPk / voucherSearch 时需要调用 voucherQuery.do。
 */
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AdapterError, GatewayError } = require('../util');

const IV = Buffer.from('db2139561c9fe068', 'utf8');
const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const NCC_HOST = 'ncc.example.internal';
const NCC_PORT = 8088;
const FRESH_MS = 3600000; // F-037：会话新鲜阈值 1 小时

function sign(bodyStr) { return crypto.createHash('sha256').update(bodyStr, 'utf8').digest('base64'); }
function makeKey(crux, cow) { return Buffer.from(crux + cow.slice(0, cow.length - crux.length), 'base64'); }
function encrypt(bodyStr, crux, cow) {
  const gzipB64 = zlib.gzipSync(Buffer.from(bodyStr, 'utf8')).toString('base64');
  const c = crypto.createCipheriv('aes-192-ctr', makeKey(crux, cow), IV);
  const ct = Buffer.concat([c.update(Buffer.from(gzipB64, 'utf8')), c.final()]);
  return Buffer.from(ct.toString('hex'), 'ascii').toString('base64');
}
function decrypt(ctB64, crux, cow) {
  const hexStr = Buffer.from(ctB64, 'base64').toString('ascii');
  const ct = Buffer.from(hexStr, 'hex');
  const d = crypto.createDecipheriv('aes-192-ctr', makeKey(crux, cow), IV);
  let s = Buffer.concat([d.update(ct), d.final()]).toString('utf8').trim();
  if (s.startsWith('"')) { try { s = JSON.parse(s); } catch (e) { /* keep */ } }
  return JSON.parse(zlib.gunzipSync(Buffer.from(s, 'base64')).toString('utf8'));
}
function httpJson(url, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
function cdpSend(ws, method, params) {
  return new Promise(res => {
    const id = Math.floor(Math.random() * 1e9);
    const onmsg = e => { const m = JSON.parse(e.data); if (m.id === id) { ws.removeEventListener('message', onmsg); res(m); } };
    ws.addEventListener('message', onmsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function withWs(tab, fn) {
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 8000);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('CDP WebSocket 连接失败')); };
  });
  try { return await fn(ws); } finally { try { ws.close(); } catch (e) { /* ignore */ } }
}

/** 向 CDP 借一次 NCC 会话（cookie + cowboy 密钥）。要求浏览器里已有打开并登录的 NCC 标签页。 */
async function borrowSession() {
  let tabs;
  try { tabs = await httpJson(`http://${CDP_HOST}:${CDP_PORT}/json`); }
  catch (e) { throw new AdapterError('network', `CDP(${CDP_PORT}) 连不上：${e.message}（需要本机 Chrome 以 --remote-debugging-port=9222 启动）`); }
  const tab = tabs.find(t => t.type === 'page' && (t.url || '').includes(NCC_HOST));
  if (!tab) throw new AdapterError('network', `未找到已打开的 NCC 标签页（需要浏览器里有登录着 ${NCC_HOST} 的标签页）`);
  const sess = await withWs(tab, async ws => {
    await cdpSend(ws, 'Network.enable', {});
    const ck = await cdpSend(ws, 'Network.getCookies', { urls: [`http://${NCC_HOST}:${NCC_PORT}/`] });
    const cookies = (ck.result && ck.result.cookies) || [];
    const cookie = cookies.map(c => `${c.name}=${c.value}`).join('; ');
    const cookiets = (cookies.find(c => c.name === 'cookiets') || {}).value || String(Date.now());
    const expr = `(function(){var found=null;
      function scan(w){ if(w["nc-lightapp-front"]&&w["nc-lightapp-front"].Cipher){found=w;return;}
        for(var i=0;i<w.frames.length;i++){try{var f=w.frames[i]; if(f&&f["nc-lightapp-front"]&&f["nc-lightapp-front"].Cipher){found=f;return;} scan(f);}catch(e){}}}
      scan(window.top);
      if(!found) return JSON.stringify({err:"no Cipher"});
      return JSON.stringify({cowboy: found["nc-lightapp-front"].Cipher.opaqueDecrypt(window.top.localStorage.getItem("cowboy"))});
    })()`;
    const m = await cdpSend(ws, 'Runtime.evaluate', { expression: expr, returnByValue: true });
    const v = m.result && m.result.result && m.result.result.value;
    let r; try { r = JSON.parse(v); } catch (e) { r = {}; }
    return { cookie, cookiets, cowboy: r.cowboy };
  });
  if (!sess.cowboy) throw new AdapterError('network', 'CDP 借会话失败：页面里未取到加密密钥（cowboy），需确认标签页已登录');
  return { ...sess, borrowedAt: Date.now() };
}

let cachedSession = null;
async function getSession() {
  if (cachedSession && Date.now() - cachedSession.borrowedAt < FRESH_MS) return cachedSession;
  cachedSession = await borrowSession();
  return cachedSession;
}

function postRaw(urlPath, busiParam, { busiaction, appcode }, sess) {
  return new Promise(resolve => {
    const crux = String(Date.now());
    const sysParamJson = { busiaction, appcode, tabid: String(Date.now()).slice(0, 13), ts: Date.now(), from: '', pagecs: sess.cookiets };
    const bodyStr = JSON.stringify({ busiParamJson: typeof busiParam === 'string' ? busiParam : JSON.stringify(busiParam), sysParamJson });
    const data = Buffer.from(encrypt(bodyStr, crux, sess.cowboy), 'utf8');
    const headers = {
      'Content-Type': 'application/json;charset=UTF-8', 'Content-Length': data.length, Cookie: sess.cookie,
      Referer: `http://${NCC_HOST}:${NCC_PORT}/nccloud/resources/workbench/public/common/main/index.html`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
      cookiets: sess.cookiets, crux, transcode: appcode, Identifications: sign(bodyStr),
    };
    const req = http.request({ host: NCC_HOST, port: NCC_PORT, path: urlPath, method: 'POST', timeout: 20000, headers }, res => {
      let out = ''; res.on('data', c => out += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, data: decrypt(out, crux, sess.cowboy) }); } catch (e) { resolve({ status: res.statusCode, err: e.message, rawLen: out.length }); } });
    });
    req.on('error', e => resolve({ err: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ err: 'timeout' }); });
    req.write(data); req.end();
  });
}

/**
 * 会话上下文：builders/ncc.js 的报文里，制单人/币种/汇率类型/paraInfo 是 '<NCC会话:xxx>' 占位符
 * （dry-run 预览保持占位符，便于人看"这些都靠会话补"）。设计上由真实适配器在发送前填入——此前本适配器
 * 漏了这一步，占位符字面量被直接发给 NCC：
 *   2026-12-09 09:14 写 DR-NH-202612-003 失败 → Expected BEGIN_OBJECT but was STRING ...
 *   path $.pk_exratetype2（NCC 要对象，收到字符串 "<NCC会话:exratetype2>"）。
 * 取值来源与 2.1 lib/ncc/insert.js 完全一致：skill ncc_api/config.json（user/currtype/exratetype2）
 * + parainfo.json。目录可用 NCC_API / NCC_API_DIR 覆盖（移植/子进程同一套）。
 */
const CTX_TTL_MS = 300000;
function skillDir() {
  return require('../../lib/selfpaths').nccApiDir(process.env.NCC_API || process.env.NCC_API_DIR);
}
let _ctx = null; let _ctxAt = 0;
function sessionCtx() {
  if (_ctx && Date.now() - _ctxAt < CTX_TTL_MS) return _ctx;
  const dir = skillDir();
  let cfg; let para;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    para = JSON.parse(fs.readFileSync(path.join(dir, 'parainfo.json'), 'utf8'));
  } catch (e) {
    throw new AdapterError('rejected', `NCC 会话上下文读取失败（${dir}）：${e.message}`);
  }
  const missing = ['user', 'currtype', 'exratetype2'].filter(k => !cfg[k] || (k === 'user' ? !cfg.user.pk : !cfg[k]));
  if (missing.length) throw new AdapterError('rejected', `NCC 会话上下文不全（${dir}/config.json 缺 ${missing.join('/')}），拒绝组包`);
  _ctx = { user: { pk: cfg.user.pk, name: cfg.user.name }, currtype: cfg.currtype, exratetype2: cfg.exratetype2, paraInfo: para, busiactionSave: '保存' };
  _ctxAt = Date.now();
  return _ctx;
}

const PH_PREFIX = '<NCC会话:';
function ctxValue(key, ctx) {
  if (key === 'user.pk') return ctx.user.pk;
  if (key === 'user.name') return ctx.user.name;
  if (key === 'currtype') return ctx.currtype;
  if (key === 'exratetype2') return ctx.exratetype2;
  if (key === 'parainfo.json') return ctx.paraInfo;
  if (key === 'busiactionSave') return ctx.busiactionSave;
  return undefined;
}
/** 深度替换占位符；未识别的键原样保留，由发送前自检拦下（宁可不发，也不发半成品给 NCC） */
function fillSession(v, ctx) {
  if (typeof v === 'string') {
    if (!v.startsWith(PH_PREFIX)) return v;
    const key = v.slice(PH_PREFIX.length, -1);
    const val = ctxValue(key, ctx);
    return val === undefined ? v : val;
  }
  if (Array.isArray(v)) return v.map(x => fillSession(x, ctx));
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = fillSession(v[k], ctx);
    return out;
  }
  return v;
}

/** catalog.js 里的 busiaction 名称映射（真实抓包里是中文动作名） */
const BUSIACTION_OF = {
  '/nccloud/gl/voucher/insert.do': '保存',
  '/nccloud/gl/voucher/delete.do': '删除',
  '/nccloud/gl/voucher/voucherQuery.do': '凭证查询',
};
const APPCODE = '20020PREPA';

function createNccRealAdapter() {
  return {
    kind: 'real', target: 'ncc',
    async send(request) {
      const sess = await getSession();
      if (!request || request.method !== 'POST' || !request.path) throw new AdapterError('rejected', 'NCC 请求缺 path');
      const busiaction = BUSIACTION_OF[request.path] || request.busiaction || '提交';
      // 2026-12-09：发送前用会话上下文填掉 <NCC会话:...> 占位符（见 sessionCtx 注释）
      const ctx = sessionCtx();
      const body = fillSession(request.body, ctx);
      const bodyStr = JSON.stringify(body);
      if (bodyStr.includes(PH_PREFIX)) {
        const left = (bodyStr.match(/<NCC会话:[^>]*>/g) || []).slice(0, 5).join('、');
        throw new AdapterError('rejected', `报文仍含未解析的会话占位符：${left}（已拦截，未发送）`);
      }
      const r = await postRaw(request.path, body, { busiaction, appcode: APPCODE }, sess);
      if (r.err) throw new AdapterError('network', `NCC 请求失败：${r.err}`);
      if (r.status !== 200) throw new AdapterError('network', `NCC 返回 HTTP ${r.status}`);
      return r.data;
    },
    async readback(query) {
      const sess = await getSession();
      if (query.kind === 'voucherByPk') {
        const body = { pk_vouchers: [query.pk], voucherState: '0', pageInfo: { pageIndex: 0, pageSize: 1 } };
        const r = await postRaw('/nccloud/gl/voucher/voucherQuery.do', body, { busiaction: '凭证查询', appcode: APPCODE }, sess);
        if (r.err) throw new AdapterError('network', `NCC 回读失败：${r.err}`);
        const row = r.data && r.data.data && r.data.data.gl_voucher && r.data.data.gl_voucher.rows && r.data.data.gl_voucher.rows[0];
        if (!row) return null;
        const v = row.values;
        return {
          pk_voucher: query.pk, period: v.period && v.period.value, num: v.num && v.num.value,
          totalDebit: v.totaldebit && v.totaldebit.value, totalCredit: v.totalcredit && v.totalcredit.value,
          explanation: v.explanation && v.explanation.value, ts: v.ts && v.ts.value,
        };
      }
      if (query.kind === 'voucherSearch') {
        // 按期间搜索同账簁同期间的凭证，供写前回查判重（catalog.js 的 preRead）
        const body = { pagecs: null, pageInfo: { pageIndex: 0, pageSize: 50 }, queryParam: { pk_accountingbook: query.bookPk, period: query.period } };
        const r = await postRaw('/nccloud/gl/voucher/voucherQuery.do', body, { busiaction: '凭证查询', appcode: APPCODE }, sess);
        if (r.err) throw new AdapterError('network', `NCC 搜索失败：${r.err}`);
        const rows = (r.data && r.data.data && r.data.data.gl_voucher && r.data.data.gl_voucher.rows) || [];
        return rows.map(row => ({ pk_voucher: row.values.pk_voucher && row.values.pk_voucher.value, period: row.values.period && row.values.period.value, num: row.values.num && row.values.num.value, explanation: row.values.explanation && row.values.explanation.value, totalDebit: row.values.totaldebit && row.values.totaldebit.value }))
          .filter(v => v.explanation === query.explanation);
      }
      throw new AdapterError('network', `NCC 适配器不支持回读 kind=${query.kind}`);
    },
  };
}

module.exports = { createNccRealAdapter, borrowSession, getSession, sessionCtx, fillSession };
