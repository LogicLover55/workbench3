#!/usr/bin/env node
/* 易税「发票明细全查询」拉取（工作台专用，只读）
 * 用法: node yishui_invdetail.mjs [项目关键词...]
 *   不带参数 = 拉 books.json 里 4 个项目（松岭/梅园/泽林/竹溪）
 * 输出: <YISHUI_DATA_DIR>/yishui_invdetail.json
 * 接口: POST /prod-api/invoice/detailQuery/goodsList（invoiceProjectId + 分页）
 * 关键字段: keepNo=报账单号 · invoiceNumber=发票号 · bookPeriod=记账所属期 · bookNo=记账凭证号 · operateStatus=10/15 已提交
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const core = require("./lib/core.cjs");   // P0：响应码校验 / 空结果熔断 / 守卫写

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = ((process.env.YISHUI_DATA_DIR || path.join(HERE, "data")).replace(/[\\/]+$/, "")) + "/";
const log = (m) => console.log(new Date().toISOString().slice(11, 19) + " " + m);
const readJson = (p, dft) => { try { return JSON.parse(fs.readFileSync(p, "utf-8")); } catch (e) { return dft; } };

// 账簿 → 易税项目关键词（可在 data/yishui_projects.json 覆盖）
// ⚠️ 2026-11-06 纠错：易税里每个项目都有【示例建工】/【电力】两份同名项目（9001/9016 松岭、9004/9010 竹溪、
//    9002/9012 梅园、9003/9013 与 9011/9014 泽林）。原来用纯项目名 includes 匹配 → 两个主体全抓且都标同一 book，
//    把【电力】公司的票抓进示例建工账簿（9010 混入 65 行）。现一律用【示例建工】全名 + 等于匹配。
const BOOK_KEYWORDS = {
  proj_a: ["【示例建工】示例发电改造项目"],
  proj_c: ["【示例建工】梅园新岭农林光互补光伏项目"],
  proj_d: ["【示例建工】示例43MW光伏项目", "【示例建工】枫林旗泽林490MW风电项目升压站建安工程"],
  proj_b: ["【示例建工】示例客户A竹溪100MW风电项目"],
};
const override = readJson(path.join(DIR, "yishui_projects.json"), null);

// 名称匹配：去空白后比较。带主体前缀【…】的关键词必须全名相等，避免【电力】同名项目混入；
// 不带前缀的旧写法仍允许包含匹配（兼容手工传参），但会打警告。
const norm = (s) => String(s || "").replace(/\s+/g, "");
function matchProject(name, kw) {
  const n = norm(name), k = norm(kw);
  if (!k) return false;
  if (n === k) return true;
  if (k.startsWith("【")) return false;
  return n.includes(k);
}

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
const PAGE_FETCH = `(async (url, body) => {
  const tk = (localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''));
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json;charset=utf-8", "Authorization": "Bearer " + tk },
    body: JSON.stringify(body)
  });
  return await r.json();
})`;

try {
  const tk = await evalJS(`(localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''))`);
  if (!tk) { log("未取到 Admin-Token（易税登录态失效？）"); process.exit(1); }
  log("token ok: " + String(tk).slice(0, 12) + "...");

  // 1) 项目树 → 名称与 id
  const tree = await evalJS(`${PAGE_FETCH}("/prod-api/invoice/project/tree", {})`);
  core.assertYsOk(tree, "项目树");
  const flat = [];
  const walk = (n) => {
    if (!n) return;
    if (Array.isArray(n)) return n.forEach(walk);
    const name = n.projectName || n.name || n.label || "";
    const id = n.invoiceProjectId || n.projectId || n.id;
    if (name && id != null) flat.push({ id: String(id), name: String(name) });
    walk(n.children || n.childList || n.list);
  };
  walk(tree.data || tree);
  log(`项目树 ${flat.length} 个`);

  const keys = process.argv.slice(2);
  const targets = [];
  if (keys.length) {
    for (const k of keys) for (const p of flat) if (matchProject(p.name, k)) targets.push(p);
  } else {
    for (const [book, words] of Object.entries(BOOK_KEYWORDS)) {
      const list = [];
      for (const w of words) {
        const hit = flat.filter(p => matchProject(p.name, w));
        if (!hit.length) log(`⚠ ${book}: 未找到项目「${w}」`);
        for (const h of hit) list.push({ ...h, book });
      }
      targets.push(...list);
    }
  }
  // 主体兜底：本工作台账簿都是【示例建工】，命中【电力】/其它主体一律拒收（防再次串项）
  const foreign = targets.filter(t => /^【(?!示例建工)/.test(norm(t.name)));
  if (foreign.length) {
    log("✗ 命中非【示例建工】主体项目，已中止：" + foreign.map(t => t.id + ":" + t.name).join(" · "));
    core.logRun({ task: "ys_invdetail", status: "fail", code: "FOREIGN_ENTITY", msg: foreign.map(t => t.id + ":" + t.name).join(";") });
    process.exit(1);
  }
  const uniq = [...new Map(targets.map(t => [t.id + "|" + t.book, t])).values()];
  log(`待查项目 ${uniq.length} 个: ` + uniq.map(t => t.id + ":" + t.name.slice(0, 14)).join(" · "));

  // 2) 逐项目分页拉取
  const rows = [];
  for (const p of uniq) {
    let pageNum = 1, total = null, got = 0;
    while (true) {
      const body = {
        invoiceProjectId: p.id, contractId: null, invoiceCode: null, invoiceNumber: null,
        billingDate: null, deductiblePeriod: null, operateStatus: null, collectDate: null,
        deductible: null, state: null, invoiceType: null, collect: null, subbmit: null, acceptor: null,
        salesTaxNo: null, salesTaxName: null, bookNo: null, totalAmountTax: null,
        params: { pageNum, pageSize: 100, deptId: [], deptIds: [], billingDate: [], deductiblePeriod: [], collectDate: [], bookPeriod: [], goodName: "", invoiceTypes: [] },
        stateArr: [],
      };
      const r = await evalJS(`${PAGE_FETCH}("/prod-api/invoice/detailQuery/goodsList", ${JSON.stringify(body)})`);
      core.assertYsOk(r, `发票明细 ${p.name.slice(0, 12)}`);
      const list = (r && r.rows) || [];
      if (total == null) total = Number(r.total || 0);
      if (!list.length) break;
      for (const x of list) {
        rows.push({
          // 易税明细行的稳定身份：同票同额的两行也有不同 invoiceId（0017）
          invoiceId: x.invoiceId == null ? null : String(x.invoiceId),
          book: p.book || "", proId: p.id, proName: x.proName || p.name,
          keepNo: x.keepNo || "", invNo: x.invoiceNumber || "", invType: x.invoiceType || "",
          bookPeriod: x.bookPeriod || "", bookNo: x.bookNo || "", operateStatus: x.operateStatus || "",
          billingDate: x.billingDate || "", noTax: Number(x.totalAmount || 0), tax: Number(x.totalTax || 0),
          amountTax: Number(x.totalAmountTax || 0), seller: x.salesTaxName || "", commodity: x.commodityName || "",
          // 2026-12-08：易税抵扣额（元）。此前漏采该字段，导致「易税已算出抵扣额」的票在本地永远显示为空，
          // 被 refreshDeductionStatus 判成 missing（实测 ID0030：接口 deductionAmount=59.02，本地 NULL）。
          // M0 通行费票据接口本身不返回该字段 → 保持 null（不补 0，0 会被误判成"易税给了 0"）。
          deductionAmount: x.deductionAmount == null ? null : Number(x.deductionAmount),
          // 2026-12-10：票面原件地址（易税 goodsList 行自带，OSS 公网可直下、无需 token）。
          // 铁路电子客票/航空行程单的销方为空，乘车人只在票面印着，只能靠这张 PDF 提
          // （tools/face_passenger.py）。此处不下载、只记地址，落库见 localwrite/invoice_ext.js。
          // notExist 是易税对"无原件"的占位字符串，按空处理。
          orgPath: !x.orgPath || /notExist/i.test(x.orgPath) ? "" : String(x.orgPath),
          filePath: !x.filePath || /notExist/i.test(x.filePath) ? "" : String(x.filePath),
          ofdPath: !x.ofdPath || /notExist/i.test(x.ofdPath) ? "" : String(x.ofdPath),
        });
      }
      got += list.length;
      if (got >= total || pageNum > 200) break;
      pageNum++;
    }
    log(`- ${p.book || ""} ${p.name.slice(0, 20)} → ${got}/${total} 张`);
  }

  const out = { queriedAt: new Date().toISOString().slice(0, 19).replace("T", " "), count: rows.length, rows };
  const w = core.writeJsonGuarded(path.join(DIR, "yishui_invdetail.json"), out, { label: "yishui_invdetail.json" });
  core.logRun({ task: "ys_invdetail", status: "ok", rows: rows.length, msg: `backup=${w.backup || "-"}` });
  const byStatus = {};
  for (const r of rows) byStatus[r.operateStatus] = (byStatus[r.operateStatus] || 0) + 1;
  log(`完成：${rows.length} 行 → yishui_invdetail.json | operateStatus 分布 ${JSON.stringify(byStatus)}`);
  process.exit(0);
} catch (e) {
  log("FAILED: " + (e && e.message));
  core.logRun({ task: "ys_invdetail", status: "fail", code: (e && e.code) || "", msg: String((e && e.message) || e).slice(0, 500) });
  process.exit(1);
}
