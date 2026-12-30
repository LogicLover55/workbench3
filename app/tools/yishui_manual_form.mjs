/**
 * 形式发票（易税票种 T0）录入易税 —— 接口版（2026-11-06）
 *
 * 用到的接口（都在已登录的易税页签内调，token 取 document.cookie 的 Admin-Token）：
 *   1) POST /invoice/identify/imgsocr                     把金额图上传进识别缓存（等价页面「上传发票文件」）
 *   2) POST /invoice/identify/saveallcacheimg             保存手工录入的票面（等价「手工录入 → 确定 → 批量保存」）
 *   3) POST /invoice/detailQuery/goodsList                按票号回查，确认真的建成了
 *
 * ⚠️ 两个实测坑（2026-11-06）：
 *   a) 保存接口**会返回 500「参数错误，请联系管理员」，但票其实已经建好**。所以不能看返回码判定，
 *      必须以 goodsList 回查为准，这是本脚本唯一的成功判据。
 *   b) 用 saveAllCacheImgReturnIds（驼峰那支）同样会建票，但那支是页面批量保存用的，参数更多；
 *      这里统一用 saveallcacheimg，只用 cacheName + mapList 两个参数。
 *
 * 用法：
 *   node tools/yishui_manual_form.mjs --amount=510.00 --date=2026-11-06 \
 *        --code=20261106 --no=20261106 [--image=<png>]
 *
 * 输出：stdout 最后一行 JSON
 *   { ok, invNo, invoiceId, operateStatus, steps }
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d = null) => {
  const hit = argv.find(a => a === `--${k}` || a.startsWith(`--${k}=`));
  if (!hit) return d;
  const i = hit.indexOf('=');
  return i < 0 ? true : hit.slice(i + 1);
};

const AMOUNT = String(arg('amount', '')).trim();
const DATE = String(arg('date', '')).trim();
const CODE = String(arg('code', '')).trim();
const NO = String(arg('no', '')).trim();
const IMAGE = String(arg('image', '')).trim();

if (!AMOUNT || !NO || !DATE) {
  console.log(JSON.stringify({ ok: false, error: '缺少参数：--amount / --date / --no 必填' }));
  process.exit(2);
}
const amt = Number(String(AMOUNT).replace(/[,\s]/g, ''));
// 2026-11-12 用户第 32 条：允许负数（红字形式发票，冲减成本用），只拒绝 0。
// 易税侧能否接受负数额面以 goodsList 回查为准（保存接口的返回码本来就不可信，见上面坑 a）。
if (!Number.isFinite(amt) || amt === 0) {
  console.log(JSON.stringify({ ok: false, error: '金额非法（不能为 0）：' + AMOUNT }));
  process.exit(2);
}

function listTabs() {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: 9222, path: '/json/list' }, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

const tabs = await listTabs();
const tab = tabs.find(t => t.type === 'page' && /218\.29\.129\.30:18080/.test(t.url || ''))
  || tabs.find(t => t.type === 'page' && /票据管理系统/.test(t.title || ''));
if (!tab) {
  console.log(JSON.stringify({ ok: false, error: '未找到易税页签：请先在 Chrome 里打开并登录票据管理系统' }));
  process.exit(3);
}

const ws = new WebSocket(tab.webSocketDebuggerUrl);
const pend = new Map();
let mid = 0;
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id); pend.delete(m.id);
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
  }
};
const send = (method, params) => new Promise((res, rej) => {
  const id = ++mid; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }));
});

const imgB64 = (IMAGE && fs.existsSync(IMAGE)) ? fs.readFileSync(IMAGE).toString('base64') : '';

const PAGE = `(async () => {
  const B64 = ${JSON.stringify(imgB64)};
  const AMT = ${amt.toFixed(2)};
  const DATE = ${JSON.stringify(DATE)};
  const CODE = ${JSON.stringify(CODE)};
  const NO = ${JSON.stringify(NO)};
  const steps = {};

  const m = document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/);
  const tk = localStorage.getItem('Admin-Token') || (m ? decodeURIComponent(m[2]) : '');
  if (!tk) return { ok: false, error: '未取到 Admin-Token（易税登录态失效，请重新登录易税）' };
  const H = { Authorization: 'Bearer ' + tk };
  const HJ = Object.assign({ 'Content-Type': 'application/json;charset=utf-8' }, H);
  const jget = async (u, ms = 20000) => (await fetch(u, { headers: H, signal: AbortSignal.timeout(ms) })).json();
  const jpost = async (u, b, ms = 60000) => (await fetch(u, {
    method: 'POST', headers: HJ, body: JSON.stringify(b), signal: AbortSignal.timeout(ms),
  })).json();

  // ---- 0) 先看这张票是不是已经在易税里（幂等，避免重复建票）----
  const lookUp = async () => {
    const q = await jpost('/prod-api/invoice/detailQuery/goodsList',
      { pageNum: 1, pageSize: 5, invoiceNumber: NO });
    const rows = (q && (q.rows || (q.data && (q.data.rows || q.data.list)))) || [];
    return rows.filter(x => String(x.invoiceNumber) === NO)[0] || null;
  };
  const existed = await lookUp();
  if (existed) {
    steps.existed = true;
    return { ok: true, invNo: NO, invoiceId: existed.invoiceId, operateStatus: existed.operateStatus, steps };
  }

  // ---- 1) 上传金额图片（拿一个真实 cacheName；识别不出票面也没关系）----
  const CACHE = 'identifyImg';
  if (B64) {
    try {
      const bin = atob(B64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const fd = new FormData();
      fd.append('files', new File([arr], 'wbform.png', { type: 'image/png' }));
      fd.append('cacheName', CACHE);
      const up = await (await fetch('/prod-api/invoice/identify/imgsocr',
        { method: 'POST', headers: H, body: fd, signal: AbortSignal.timeout(60000) })).json();
      steps.upload = { code: up.code, msg: up.msg };
    } catch (e) { steps.uploadErr = String(e && e.message || e); }
  }

  // ---- 2) 保存票面（手工录入的等价调用）----
  const row = {
    invoiceType: 'T0',              // 易税字典 invoice_type：T0 = 形式发票
    billingDate: DATE,
    invoiceCode: CODE || null,
    invoiceNumber: NO,
    totalAmount: AMT,               // 合计金额
    amountTax: AMT,
    soothAmount: AMT,
    totalTax: 0,
    operateStatus: 'add',
    checked: true,
  };
  let saveResp = null;
  try {
    saveResp = await jpost('/prod-api/invoice/identify/saveallcacheimg', { cacheName: CACHE, mapList: [row] });
  } catch (e) { steps.saveErr = String(e && e.message || e); }
  steps.save = saveResp ? { code: saveResp.code, msg: saveResp.msg, data: JSON.stringify(saveResp.data || null).slice(0, 200) } : null;

  // ---- 3) 回查确认（唯一成功判据：返回码不可信）----
  let hit = null;
  for (let i = 0; i < 8; i++) {
    await new Promise(r => setTimeout(r, 1200));
    try { hit = await lookUp(); } catch (e) { steps.lookErr = String(e && e.message || e); }
    if (hit) break;
  }
  if (!hit) {
    const msg = String((saveResp && saveResp.msg) || steps.saveErr || '');
    return { ok: false, invNo: NO, error: '易税里查不到这张票，保存没有生效' + (msg ? '（易税回：' + msg + '）' : ''), steps };
  }
  steps.verified = true;
  return { ok: true, invNo: NO, invoiceId: hit.invoiceId, operateStatus: hit.operateStatus,
    filePath: hit.filePath || null, steps };
})()`;

let result;
try {
  const r = await send('Runtime.evaluate', { expression: PAGE, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) result = { ok: false, error: '页面脚本报错：' + JSON.stringify(r.exceptionDetails).slice(0, 400) };
  else result = r.result.value;
} catch (e) {
  result = { ok: false, error: String(e && e.message || e) };
}
ws.close();
console.log(JSON.stringify(result));
if (!result || result.ok !== true) process.exit(1);
