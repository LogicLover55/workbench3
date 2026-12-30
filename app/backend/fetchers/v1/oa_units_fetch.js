#!/usr/bin/env node
// 转账通知单：从 OA 流程详情读取「填制单位 / 往来单位」，用于项目归属
// 只读；缓存到 data/oa_units.json，只补新增 fdId
const fs = require("fs");
const path = require("path");
const http = require("http");
const core = require("./lib/core.cjs");   // P0：写前备份 / 原子替换

const D = path.join(__dirname, "data");
const CACHE = path.join(D, "oa_units.json");
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf-8")); } catch (e) { return d; } };
const tabs = () => new Promise((res, rej) => {
  http.get({ host: "127.0.0.1", port: 9222, path: "/json" }, r => {
    let d = ""; r.on("data", c => d += c); r.on("end", () => res(JSON.parse(d)));
  }).on("error", rej);
});

(async () => {
  const arg = (n, d = "") => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
  };
  // --fd=id1,id2   定向补抓指定单据（2026-11-12：v2 新发起的转账单不在 oa_done.json 里，只能定向抓）
  // --from=<json>  换输入清单（默认 oa_done.json；可指 v2 的 data/oa_myflow.json）
  const fdArg = arg("fd");
  const fromArg = arg("from");
  const oaFile = fromArg ? path.resolve(fromArg) : path.join(D, "oa_done.json");
  const oa = read(oaFile, { rows: [] });
  const rows = oa.rows || [];
  // 只处理「转账通知单」（ZZTZD）；「公司内部资金转帐审批表」标题已带项目名，不需要读详情
  const targets = fdArg
    ? fdArg.split(",").map(s => s.trim()).filter(Boolean).map(fdId => ({ fdId, title: "转账通知单（定向补抓）" }))
    : rows.filter(r => /转[帐账]通知单/.test(r.title || ""));
  const cache = read(CACHE, { fetchedAt: "", units: {} });
  cache.units = cache.units || {};
  const missing = targets.filter(r => !cache.units[r.fdId]);
  console.log(`清单 ${path.basename(oaFile)}：资金类流程 ${targets.length} 条，已缓存 ${targets.length - missing.length}，待补 ${missing.length}`);

  if (missing.length) {
    const list = await tabs();
    const tab = list.find(t => t.type === "page" && (t.url || "").includes("oa.example.com"));
    if (!tab) throw new Error("未找到 OA 标签页，请先在 Chrome 登录 OA（www.oa.example.com）");
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP WebSocket 连接失败")); });
    let id = 0; const pend = new Map();
    const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); } };

    let ok = 0, fail = 0;
    for (const r of missing) {
      const url = `/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${r.fdId}`;
      const expr = `fetch(${JSON.stringify(url)},{credentials:'include'}).then(r=>r.text()).then(t=>{
        var d=new DOMParser().parseFromString(t,'text/html');
        function v(n){var e=d.querySelector('input[name="extendDataFormInfo.value('+n+'.name)"]');return e?e.value:'';}
        return {fill:v('fd_3c5543fe4d146e'),peer:v('fd_3c55441107ae8e'),issue:v('fd_3c5544119a2a16')};
      })`;
      try {
        const res = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
        const v = res.result && res.result.value;
        if (v && (v.fill || v.peer)) {
          cache.units[r.fdId] = { fill: v.fill || "", peer: v.peer || "", issue: v.issue || "", docNo: r.docNo || "" };
          ok++;
        } else { fail++; }
      } catch (e) { fail++; }
      if (ok % 20 === 0 && ok) console.log(`  进度 ${ok}/${missing.length}`);
    }
    ws.close();
    cache.fetchedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
    core.backupFile(CACHE);
    core.atomicWrite(CACHE, JSON.stringify(cache, null, 1));
    console.log(`✅ 补全 ${ok} 条，失败 ${fail} 条，缓存已写入 ${path.basename(CACHE)}`);
  } else {
    console.log("✅ 无需补全");
  }

  // 分布统计
  const cnt = {};
  for (const r of targets) {
    const u = cache.units[r.fdId] || {};
    const key = `${u.fill || "（空）"} → ${u.peer || "（空）"}`;
    cnt[key] = (cnt[key] || 0) + 1;
  }
  console.log("\n填制单位 → 往来单位 分布（Top 15）：");
  Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 15).forEach(([k, v]) => console.log(`  ${v}\t${k}`));
})().catch(e => { console.error("❌", e.message); process.exit(1); });
