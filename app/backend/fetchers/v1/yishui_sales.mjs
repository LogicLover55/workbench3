#!/usr/bin/env node
/* 易税销项发票明细查询（工作台专用，只读）
 * 用法: node yishui_sales.mjs [start] [end]   默认 当年-01-01 ~ 当天
 * 输出: (YISHUI_DATA_DIR || <脚本目录>/data)/yishui_sales.json
 * 接口: GET /prod-api/invoice/invoiceReport/list（开票日期必须逗号序列化）
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const core = require("./lib/core.cjs");   // P0：响应码校验 / 空结果熔断 / 守卫写

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = ((process.env.YISHUI_DATA_DIR || path.join(HERE, "data")).replace(/[\\/]+$/, "")) + "/";
const pad = (x) => String(x).padStart(2, "0");
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const log = (m) => console.log(new Date().toISOString().slice(11, 19) + " " + m);

const start = process.argv[2] || `${new Date().getFullYear()}-01-01`;
const end = process.argv[3] || today();

const tabs = await (await fetch("http://127.0.0.1:9222/json")).json();
const tab = tabs.find(t => t.type === "page" && (t.url || "").includes("yishui.example.com:18080/invoice"));
if (!tab) { log("易税标签页未找到（Chrome 需打开并登录易税）"); process.exit(1); }

const ws = new WebSocket(tab.webSocketDebuggerUrl);
let mid = 0; const pend = new Map();
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error("ws connect timeout")), 15000);
  ws.onopen = () => { clearTimeout(t); res(); };
  ws.onerror = () => rej(new Error("ws error"));
});
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
};
const send = (method, params) => new Promise((res, rej) => { const id = ++mid; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
function evalJS(expr, timeoutMs = 30000) {
  return Promise.race([
    (async () => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error("page eval error: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    })(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("eval timeout")), timeoutMs)),
  ]);
}
const PAGE_FETCH = `(async (url, body, method) => {
  const tk = (localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''));
  const r = await fetch(url, {
    method: method || "POST",
    headers: { "Content-Type": "application/json;charset=utf-8", "Authorization": "Bearer " + tk },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return await r.json();
})`;

try {
  const tkRaw = await evalJS(`(localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''))`);
  if (!tkRaw) { log("未取到 Admin-Token（易税登录态失效？）"); process.exit(1); }
  log("token head: " + String(tkRaw).slice(0, 16) + "...");

  // ⚠ Tomcat 拒绝查询串中的原始 [ ]，必须 %5B %5D 编码（skill 文档未记此坑）
  const q = `/prod-api/invoice/invoiceReport/list?selfFlag=false&negFlag=false&params%5BnotCancel%5D=1&params%5BbillingDate%5D=${encodeURIComponent(start + "," + end)}`;
  const rows = [];
  let pageNum = 1;
  for (;;) {
    const resp = await evalJS(`${PAGE_FETCH}(${JSON.stringify(q + "&pageNum=" + pageNum + "&pageSize=100")}, undefined, "GET")`, 40000);
    core.assertYsOk(resp, `销项明细第${pageNum}页`);
    const r = (resp && resp.rows) || [];
    rows.push(...r);
    log(`第 ${pageNum} 页: ${r.length} 行（累计 ${rows.length}）`);
    if (r.length < 100) break;
    pageNum += 1;
    if (pageNum > 80) { log("超过 8000 行，停止翻页"); break; }
    await new Promise((r2) => setTimeout(r2, 300));
  }
  const slim = rows.map(r => ({
    invNo: r.invoiceNumber, proName: r.proName, purchaser: r.purchaserName, contract: r.contractaName,
    noTax: Number(r.totalAmount || 0), tax: Number(r.totalTax || 0), amountTax: Number(r.amountTax || 0),
    taxRate: r.taxRate, billingDate: r.billingDate, invType: r.invoiceType, state: r.state, remark: r.remark || "",
  }));
  const w = core.writeJsonGuarded(DIR + "yishui_sales.json",
    { queriedAt: new Date().toISOString(), start, end, count: slim.length, rows: slim },
    { label: "yishui_sales.json", maxShrink: (process.argv[2] || process.argv[3]) ? 0 : 0.1 });
  core.logRun({ task: "ys_sales", status: "ok", rows: slim.length, msg: `backup=${w.backup || "-"}` });
  log(`完成. 销项明细 ${slim.length} 张（${start} ~ ${end}）`);
  process.exit(0);
} catch (e) {
  log("查询失败: " + e.message);
  core.logRun({ task: "ys_sales", status: "fail", code: (e && e.code) || "", msg: String(e.message || e).slice(0, 500) });
  process.exit(1);
}
