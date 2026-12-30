'use strict';
/**
 * 易税真实适配器（2026-12-02 封装接入）。
 * 复用 2.1 已验证可用的客户端实现（legacy/v2_workbench2/backend/fetchers/ysapi.js，
 * 本身是从 v1 lib/ys_upload.cjs 移植、已验证过的真实实现，不是本次新写的猜测代码）。
 *
 * F-150 实测结论（2026-12-01）：易税的 Admin-Token 本质是明文 document.cookie（非 HttpOnly），
 * 与 userName/password 同级存放；CDP 取值和页面内 fetch 是同一回事，只是取值方式不同，不是互斥方案。
 * 这里采用 CDP Runtime.evaluate 读 document.cookie 取 token，Node 直连发真实业务请求（不经页面 fetch，
 * 减少对浏览器标签页存活的依赖，只在"取token"这一步短暂借用标签页）。
 *
 * send(request, ctx)：request 来自 gateway/builders/yishui.js（Y.bookKeep 等），形如
 *   { method:'POST', path:'/invoice/invoice4submit/bookKeep', body }
 * readback(query, ctx)：query.kind === 'invoiceRow' 时查询发票明细行当前状态。
 */
const http = require('http');
const { AdapterError } = require('../util');

const YS_HOST = 'yishui.example.com';
const YS_PORT = 18080;
const API_PREFIX = '/prod-api';
const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const TOKEN_FRESH_MS = 10 * 60 * 1000; // 与 2.1 ysapi.js 一致：10 分钟内复用

function httpJson(url, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout, headers: { Connection: 'close' } }, r => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('CDP 返回非 JSON')); } });
    });
    req.on('timeout', () => req.destroy(new Error('CDP 超时')));
    req.on('error', reject);
  });
}

async function cdpEvalOnYishuiTab(expr, timeout = 15000) {
  const tabs = await httpJson(`http://${CDP_HOST}:${CDP_PORT}/json`);
  const tab = (tabs || []).find(t => t.type === 'page' && (t.url || '').includes(`${YS_HOST}:${YS_PORT}`));
  if (!tab) throw new AdapterError('network', `未找到已打开的易税标签页（需要浏览器里有登录着 ${YS_HOST}:${YS_PORT} 的标签页）`);
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP 连接超时')), timeout);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('CDP 连接失败')); };
  });
  try {
    let id = 0; const pend = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    const m = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (!m || !m.result) throw new Error('易税页面无响应');
    if (m.result.exceptionDetails) throw new Error('易税页面取值失败');
    return m.result.result && m.result.result.value;
  } finally { try { ws.close(); } catch (e) { /* ignore */ } }
}

let TOKEN = ''; let TOKEN_AT = 0;
async function getToken(force) {
  if (!force && TOKEN && Date.now() - TOKEN_AT < TOKEN_FRESH_MS) return TOKEN;
  const expr = "(localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''))";
  const tk = await cdpEvalOnYishuiTab(expr);
  if (!tk) throw new AdapterError('network', '易税登录态失效：需要在浏览器里重新登录易税');
  TOKEN = String(tk); TOKEN_AT = Date.now();
  return TOKEN;
}

/** 业务 JSON 请求（POST/PUT 等，body 为 JSON），401 自动强刷一次 token 重试 */
function ysRequest(method, pathname, body, timeout = 60000) {
  return new Promise(async (resolve) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let tk;
      try { tk = await getToken(attempt > 0); } catch (e) { return resolve({ err: e.message }); }
      const data = body !== undefined ? JSON.stringify(body) : undefined;
      const headers = { Authorization: 'Bearer ' + tk };
      if (data != null) { headers['Content-Type'] = 'application/json;charset=utf-8'; headers['Content-Length'] = Buffer.byteLength(data); }
      const result = await new Promise(res => {
        const req = http.request({ host: YS_HOST, port: YS_PORT, path: API_PREFIX + pathname, method, timeout, headers }, r => {
          let d = ''; r.on('data', c => d += c);
          r.on('end', () => { try { res({ status: r.statusCode, json: JSON.parse(d) }); } catch (e) { res({ status: r.statusCode, parseErr: e.message, raw: d.slice(0, 200) }); } });
        });
        req.on('timeout', () => { req.destroy(); res({ err: 'timeout' }); });
        req.on('error', e => res({ err: e.message }));
        if (data != null) req.write(data);
        req.end();
      });
      if (result.err) return resolve(result);
      if (result.json && result.json.code === 401 && attempt === 0) continue; // 强刷 token 重试一次
      return resolve(result);
    }
    resolve({ err: '易税鉴权失败（重试后仍 401）' });
  });
}

function createYishuiRealAdapter() {
  return {
    kind: 'real', target: 'yishui',
    async send(request) {
      if (!request || !request.path) throw new AdapterError('rejected', '易税请求缺 path');
      const method = request.method || 'POST';
      const r = await ysRequest(method, request.path, request.body);
      if (r.err) throw new AdapterError('network', `易税请求失败：${r.err}`);
      if (!r.json) throw new AdapterError('network', `易税返回非 JSON（HTTP ${r.status}）：${r.raw || ''}`);
      if (r.json.code !== 200) throw new AdapterError('rejected', r.json.msg || r.json.message || `易税接口错误（code=${r.json.code}）`);
      return r.json;
    },
    async readback(query) {
      if (query.kind === 'invoiceRow') {
        // 改用 legacy/v2_workbench2/backend/fetchers/yishuiPool.js 里已实测验证过的接口：
        // POST /invoice/invoice4submit/listinfo，按票号精确查询 { params, invoiceNumber }。
        // 实测确认的返回字段：operateStatus/deductionAmount/bookPeriod/bookNo/proId 等
        // （yishuiPool.js 顶部注释列出的完整字段清单），不是本次猜测的。
        const body = { params: { pageNum: 1, pageSize: 50, deptIds: [], deptId: [], invoiceTypes: [], billingDate: [] }, invoiceNumber: String(query.invNo) };
        const r = await ysRequest('POST', '/invoice/invoice4submit/listinfo', body);
        if (r.err) throw new AdapterError('network', `易税回读失败：${r.err}`);
        if (!r.json) throw new AdapterError('network', `易税回读返回非 JSON（HTTP ${r.status}）`);
        const rows = r.json.rows || [];
        // 同票号可能多行（一票多行：补助/明细拆行、不同项目/批次），必须按源端行 ID 精确匹配。
        // 2026-12-09 修：listinfo 返回的行 ID 字段名是 invoiceId（实测原文），不是 ysInvoiceId/id；
        //   原来只认 ysInvoiceId||id → 永远匹配不上 → 回落 candidates[0]（同票另一条已提交行），
        //   于是「写前回读」把兄弟行的状态当成自己的：deduction 误判"已有抵扣额"、bookKeep 误判
        //   "已是目标期间/号" 全部 noop，实际一条没写，本地停在 05 永远提不上（11 期 85 号三票）。
        const row = readbackRow(rows, query);
        if (!row) return null;
        const toCents = v => (v == null ? null : Math.round(Number(v) * 100));
        return { operateStatus: row.operateStatus, bookPeriod: row.bookPeriod, bookNo: row.bookNo, costType: row.costType, costTypeName: row.costTypeName, deductionCents: toCents(row.deductionAmount) };
      }
      throw new AdapterError('network', `易税适配器不支持回读 kind=${query.kind}`);
    },
  };
}

/**
 * 按票号查易税「发票明细全查询」全字段（P7-#5 新增导出的只读能力，不是新适配器）。
 * 接口与 2.1 tools/yishui_lookup.mjs 完全一致：POST /prod-api/invoice/detailQuery/goodsList，
 * body {pageNum,pageSize,invoiceNumber}；易税按票号是模糊查，这里只留票号完全相等的行。
 */
async function lookupByInvoiceNo(invNo, { pageSize = 200, timeout = 60000 } = {}) {
  const no = String(invNo || '').trim();
  if (!no) throw new AdapterError('rejected', '需要发票号码');
  const body = { pageNum: 1, pageSize, invoiceNumber: no };
  const r = await ysRequest('POST', '/invoice/detailQuery/goodsList', body, timeout);
  if (r.err) throw new AdapterError('network', `易税查询失败：${r.err}`);
  if (!r.json) throw new AdapterError('network', `易税查询返回非 JSON（HTTP ${r.status}）`);
  const rows = r.json.rows || (r.json.data && (r.json.data.rows || r.json.data.list)) || [];
  const exact = rows.filter(x => String(x.invoiceNumber || '') === no);
  return { invNo: no, rows: exact.length ? exact : rows, rawTotal: rows.length, exactCount: exact.length };
}

/**
 * 按票号取易税当前全部明细行（P7-#8/#9 需要的"一票多行"读能力）。
 * 用已实测的 /invoice/invoice4submit/listinfo（与 readback 同一接口），按 proId 过滤到目标项目，
 * 返回行级现值：源端行 ID / 状态 / 期间 / 号 / 费用类型 / 抵扣额 / 价税合计 / 税额。
 * 金额一律转整数分；易税给什么就返回什么，缺的字段保持 null（不猜）。
 */
async function rowsByInvoiceNo(invNo, proId) {
  const body = { params: { pageNum: 1, pageSize: 200, deptIds: [], deptId: [], invoiceTypes: [], billingDate: [] }, invoiceNumber: String(invNo) };
  const r = await ysRequest('POST', '/invoice/invoice4submit/listinfo', body);
  if (r.err) throw new AdapterError('network', `易税明细查询失败：${r.err}`);
  if (!r.json) throw new AdapterError('network', `易税明细查询返回非 JSON（HTTP ${r.status}）`);
  const all = r.json.rows || [];
  const rows = (proId ? all.filter(x => String(x.proId) === String(proId)) : all)
    .filter(x => String(x.invoiceNumber ?? '') === String(invNo));
  const cents = v => (v == null || v === '' ? null : Math.round(Number(v) * 100));
  return rows.map(x => ({
    ysInvoiceId: sourceIdOf(x),
    invNo: String(x.invoiceNumber),
    proId: x.proId == null ? null : String(x.proId),
    proName: x.proName || null,
    keepNo: x.keepNo || null,
    operateStatus: x.operateStatus == null ? null : String(x.operateStatus),
    bookPeriod: x.bookPeriod || null,
    bookNo: x.bookNo == null ? null : String(x.bookNo).trim(),
    costType: x.costType == null ? null : String(x.costType),
    costTypeName: x.costTypeName || null,
    deductionCents: cents(x.deductionAmount),
    totalCents: cents(x.totalAmountTax != null ? x.totalAmountTax : x.amountTax),
    taxCents: cents(x.totalTax != null ? x.totalTax : x.taxAmount),
    noTaxCents: cents(x.totalAmount != null ? x.totalAmount : x.amount),
    billingDate: x.billingDate || null,
    seller: x.salesTaxName || null,
    invType: x.invoiceType == null ? null : String(x.invoiceType),
    acceptor: x.acceptor || null,
    acceptDate: x.acceptDate || null,
  }));
}

/** 2026-12-20 阶段 7：易税项目清单（新建账套发现用；复用同一套 token + 请求客户端） */
async function listProjects(timeout = 8000) {
  const r = await ysRequest('GET', '/invoice/project/list?pageNum=1&pageSize=1000', undefined, timeout);
  if (r.err) throw new AdapterError('network', r.err);
  if (r.status && r.status >= 400) throw new AdapterError('network', `易税项目接口 HTTP ${r.status}`);
  return (r.json && (r.json.rows || (r.json.data && r.json.data.rows))) || [];
}

function sourceIdOf(row) { return row.invoiceId ?? row.ysInvoiceId ?? row.id ?? null; }

function readbackRow(rows, query) {
  const id = String(query.ysInvoiceId ?? '');
  const exact = rows.filter(row => {
    if (id && String(sourceIdOf(row) ?? '') !== id) return false;
    if (String(row.invoiceNumber ?? '') !== String(query.invNo)) {
      if (id) throw new AdapterError('rejected', '易税源行与票号不一致，暂停处理');
      return false;
    }
    if (!query.proId || String(row.proId) === String(query.proId)) return true;
    if (id && row.proId != null && !['', '-1'].includes(String(row.proId))) {
      throw new AdapterError('rejected', '易税源行所属项目已变化，暂停处理');
    }
    return false;
  });
  if (exact.length > 1) throw new AdapterError('rejected', '易税回读匹配多行，暂停处理');
  return exact[0] || null;
}

module.exports = { createYishuiRealAdapter, getToken, lookupByInvoiceNo, rowsByInvoiceNo, listProjects, readbackRow };
