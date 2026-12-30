#!/usr/bin/env node
/* 易税「项目开票申请」拉取（工作台专用，只读）
 * 用法: node yishui_billing.mjs [--months N]
 *   不带参数 = books.json 里 inScope 账簿的易税 proId 全部纳入，取最近 N 个月（默认 12）的申请
 *   （2026-12-18：默认由 3 个月放宽到 12 个月 —— 待生成开票单里有 2026-07/08/09 的申请，
 *    3 个月窗口抓不到 2306/2332/2345，导致梅园开票单取不到甲方与附加税三项。）
 * 输出: <YISHUI_DATA_DIR>/yishui_billing.json
 *
 * 为什么需要（D5）：开票单在 OA 表单里只有「应承担的附加税费」合计，缺城建/教育/地方教育三项；
 *   三项源明细只在易税开票申请详情的 internalPaymentForm 里。
 * 接口: GET  /prod-api/invoice/detail/list?pageNum=&pageSize=        项目开票申请列表
 *       POST /prod-api/invoice/detail/getBillingDataByID  body = "2395"（纯 ID 字符串，传对象 500）
 * 注意: projectPaymentForm 是预缴口径（25,432.49/城建 1,271.62…），**不是**应承担税金，勿混用。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const core = require("./lib/core.cjs");   // 响应码校验 / 空结果熔断 / 守卫写

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = ((process.env.YISHUI_DATA_DIR || path.join(HERE, "data")).replace(/[\\/]+$/, "")) + "/";
const log = (m) => console.log(new Date().toISOString().slice(11, 19) + " " + m);

// 账簿 → 易税 proId（唯一来源 config/books.json，不在此重复维护）
function loadTargets() {
  const f = path.join(HERE, "..", "..", "..", "config", "books.json");
  const j = JSON.parse(fs.readFileSync(f, "utf-8"));
  const out = [];
  for (const b of j.books || []) {
    if (b.inScope === false) continue;
    const pid = String(((b.yishui || {}).proId) || "");
    if (!pid) continue;
    out.push({ book: b.key, proId: pid, proName: (b.yishui || {}).proName || b.project || "" });
  }
  return out;
}

// 期间窗口：YYYY-MM，含当月
function monthsAgo(n) {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
const argMonths = (() => {
  const i = process.argv.indexOf("--months");
  const v = i > 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : Number(process.env.YISHUI_BILLING_MONTHS || 12);
})();
const MIN_PERIOD = monthsAgo(argMonths - 1);

const cents = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100));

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
function evalJS(expr, timeoutMs = 60000) {
  return Promise.race([
    (async () => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error("page eval error: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    })(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("eval timeout")), timeoutMs)),
  ]);
}
const PAGE_GET = `(async (url) => {
  const tk = (localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''));
  const r = await fetch(url, { method: "GET", headers: { "Authorization": "Bearer " + tk } });
  return await r.json();
})`;
const PAGE_POST = `(async (url, body) => {
  const tk = (localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''));
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json;charset=utf-8", "Authorization": "Bearer " + tk },
    body: body
  });
  return await r.json();
})`;

try {
  const tk = await evalJS(`(localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''))`);
  if (!tk) { log("未取到 Admin-Token（易税登录态失效？）"); process.exit(1); }
  log("token ok: " + String(tk).slice(0, 12) + "...");

  const targets = loadTargets();
  const byPro = new Map(targets.map(t => [t.proId, t]));
  log(`纳入项目 ${targets.length} 个: ` + targets.map(t => t.proId + ":" + t.book).join(" · ") + ` | 期间 >= ${MIN_PERIOD}`);

  // 1) 列表（分页全量取，本地按 proId 白名单筛；列表接口无可用的期间过滤参数，实测只认分页 + params[字段]）
  const listRows = [];
  let pageNum = 1, total = null;
  while (true) {
    const r = await evalJS(`${PAGE_GET}(${JSON.stringify(`/prod-api/invoice/detail/list?pageNum=${pageNum}&pageSize=100`)})`);
    core.assertYsOk(r, "开票申请列表");
    const rows = (r && r.rows) || [];
    if (total == null) total = Number(r.total || 0);
    if (!rows.length) break;
    listRows.push(...rows);
    if (listRows.length >= total || pageNum > 100) break;
    pageNum++;
  }
  log(`列表 ${listRows.length}/${total} 行`);

  // 2) 白名单 + 期间筛（期间取 billingPeriod；空期间的也算进来，留给匹配阶段判断）
  const picked = listRows.filter(x => {
    const pid = String(x.invoiceProjectId || "");
    if (!byPro.has(pid)) return false;
    const per = String(x.billingPeriod || "");
    return !per || per >= MIN_PERIOD;
  });
  log(`命中 ${picked.length} 张申请（白名单内且期间有效）`);

  // 3) 逐张取详情（internalPaymentForm 只有详情接口给）
  const rows = [];
  const failed = [];
  for (const x of picked) {
    const id = String(x.invoiceBillingDetailId || "");
    if (!id) continue;
    let d = null;
    try {
      // body 必须是裸 ID 文本（"2395"）；传 JSON 字符串（带引号）或对象都报 500 参数错误（2026-12-14 实测）
      d = await evalJS(`${PAGE_POST}(${JSON.stringify("/prod-api/invoice/detail/getBillingDataByID")}, ${JSON.stringify(id)})`, 40000);
    } catch (e) {
      failed.push(`${id}:${String(e.message).slice(0, 80)}`);
      continue;
    }
    const det = (d && (d.data || d)) || null;
    if (!det || (d && d.code && String(d.code) !== "200")) { failed.push(`${id}:${JSON.stringify(d).slice(0, 100)}`); continue; }
    const ip = det.internalPaymentForm || {};
    rows.push({
      billingId: id,
      proId: String(det.invoiceProjectId || x.invoiceProjectId || ""),
      proName: det.proName || x.proName || "",
      period: String(x.billingPeriod || det.billingPeriod || ""),
      status: String(x.status == null ? "" : x.status),
      statusMsg: String(det.resultMsg || ""),
      invoiceType: String(x.invoiceType || det.invoiceType || ""),
      amountCents: cents(x.billingAmount != null ? x.billingAmount : det.billingAmount),
      taxCents: cents(x.billingTax != null ? x.billingTax : det.billingTax),
      netCents: cents(x.billingAmountNotTax != null ? x.billingAmountNotTax : det.billingAmountNotTax),
      rate: String(x.taxRate || det.taxRate || ""),
      buyerName: x.partyaName || det.partyaName || "",
      contractName: x.contractaName || det.contractaName || "",
      vatCents: cents(ip.actuallyPaidVatAmount),
      surtaxTotalCents: cents(ip.addTaxAmount),
      cityCents: cents(ip.urbanConstructTaxAmount),
      eduCents: cents(ip.eduAdditionTaxAmount),
      localEduCents: cents(ip.localEduAdditionTaxAmount),
      withholdTotalCents: cents(ip.actuallyAndAdd),
      raw: { internalPaymentForm: ip, projectPaymentForm: det.projectPaymentForm || null },
    });
    await new Promise(r => setTimeout(r, 60));   // 60ms/张，礼貌节流
  }
  if (!rows.length && picked.length) {
    throw new core.ExtError("PARSE_FAILED", `开票申请详情全部失败（${failed.length} 张）：${failed.slice(0, 3).join("；")}`);
  }
  if (failed.length) log(`⚠ ${failed.length} 张详情失败：${failed.slice(0, 5).join("；")}`);

  const out = { queriedAt: new Date().toISOString().slice(0, 19).replace("T", " "), minPeriod: MIN_PERIOD, count: rows.length, failed, rows };
  // 开票申请按期间滚动：上个月的表本来就会比这次少，不适用「缩水拒绝覆盖」
  const w = core.writeJsonGuarded(path.join(DIR, "yishui_billing.json"), out, { label: "yishui_billing.json", maxShrink: 0 });
  core.logRun({ task: "ys_billing", status: "ok", rows: rows.length, msg: `backup=${w.backup || "-"}` });
  log(`完成：${rows.length} 张 → yishui_billing.json（期间 >= ${MIN_PERIOD}）`);
  process.exit(0);
} catch (e) {
  log("FAILED: " + (e && e.message));
  core.logRun({ task: "ys_billing", status: "fail", code: (e && e.code) || "", msg: String((e && e.message) || e).slice(0, 500) });
  process.exit(1);
}
