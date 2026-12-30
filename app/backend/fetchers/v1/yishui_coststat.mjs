#!/usr/bin/env node
/* 易税「项目成本费用统计表」拉取（工作台专用，只读）
 * 用法: node yishui_coststat.mjs [startMonth] [endMonth]   默认 当年-01 ~ 当月
 * 输出: <YISHUI_DATA_DIR>/yishui_coststat.json
 * 接口: GET /prod-api/report/costStat/list?proId=&params[deptIds]=&params[deptId]=&params[period]=YYYY-MM
 * 返回: {data:[科目树节点]}，叶子节点带 proName/deptName/period/money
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
const now = new Date();
const year = now.getFullYear();
const start = process.argv[2] || `${year}-01`;
const end = process.argv[3] || `${year}-${pad(now.getMonth() + 1)}`;
const log = (m) => console.log(new Date().toISOString().slice(11, 19) + " " + m);

// 账簿 → 易税项目（proId）。泽林实际发生额在 490MW 升压站(9011)，竹溪在电力口径(9010)
const PROJECTS = [
  { book: "proj_a", label: "松岭", proId: 9001, note: "【示例建工】示例发电改造项目" },
  { book: "proj_c", label: "梅园", proId: 9002, note: "【示例建工】梅园新岭农林光互补光伏项目" },
  { book: "proj_d", label: "泽林", proId: 9011, note: "【示例建工】枫林旗泽林490MW风电项目升压站建安工程" },
  { book: "proj_d", label: "泽林", proId: 9003, note: "【示例建工】示例43MW光伏项目（2026 年无成本发生）" },
  { book: "proj_b", label: "竹溪", proId: 9010, note: "【电力】示例客户A竹溪100MW风电项目" },
  { book: "proj_b", label: "竹溪", proId: 9004, note: "【示例建工】示例客户A竹溪100MW风电项目（2026 年无成本发生）" },
];

function monthsBetween(a, b) {
  const [y1, m1] = a.split("-").map(Number), [y2, m2] = b.split("-").map(Number);
  const out = [];
  let y = y1, m = m1;
  while (y < y2 || (y === y2 && m <= m2)) {
    out.push(`${y}-${pad(m)}`);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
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
const FETCH = `(async (url) => {
  const tk = (localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''));
  const r = await fetch(url, { headers: { "Authorization": "Bearer " + tk } });
  return await r.json();
})`;

const levelOf = (code) => {
  const c = String(code || "");
  if (!/^\d+$/.test(c)) return 0;
  return c.length <= 4 ? 1 : Math.floor((c.length - 4) / 2) + 1;
};

try {
  const tk = await evalJS(`(localStorage.getItem('Admin-Token')||decodeURIComponent(((document.cookie.match(/(^|;\\s*)Admin-Token=([^;]*)/)||[])[2])||''))`);
  if (!tk) { log("未取到 Admin-Token（易税登录态失效？）"); process.exit(1); }
  log("token ok");

  const months = monthsBetween(start, end);
  log(`期间 ${start} ~ ${end}（${months.length} 个月）, 项目 ${PROJECTS.length} 个`);

  const rows = [];           // 非零明细（项目×月×叶子科目）
  const subjects = {};       // 全量科目结构（去重）
  let sampleTree = null;     // 松岭首个有数据的月份完整树（供原表 sheet）
  let sampleMeta = null;

  for (const p of PROJECTS) {
    let totalProj = 0;
    for (const month of months) {
      const url = `/prod-api/report/costStat/list?proId=${p.proId}&params%5BdeptIds%5D=&params%5BdeptId%5D=&params%5Bperiod%5D=${encodeURIComponent(month)}`;
      let resp;
      try { resp = await evalJS(`${FETCH}(${JSON.stringify(url)})`); core.assertYsOk(resp, `${p.label}/${month}`); }
      catch (e) {
        if (e && (e.code === "AUTH_EXPIRED" || e.code === "RATE_LIMITED")) throw e;   // 会话/限流：整批中止
        log(`✗ ${p.label}/${p.proId} ${month}: ${String(e.message).slice(0, 80)}`); continue;
      }
      const tree = (resp && resp.data) || [];
      // 遍历：记录科目结构 + 叶子金额
      const walk = (nodes, parents) => {
        for (const n of nodes || []) {
          const code = String(n.code || "");
          const pathArr = [...parents, n.name];
          if (code && !subjects[code]) {
            subjects[code] = {
              code, name: n.name, level: levelOf(code),
              parentCode: parents.length ? (parents.__codes || [])[parents.length - 1] || "" : "",
              parentName: parents.length ? parents[parents.length - 1] : "",
              path: pathArr.join("\\"),
            };
          }
          const kids = n.children || [];
          if (!kids.length) {
            const amt = Number(n.money) || 0;
            if (Math.abs(amt) > 0.004) {
              rows.push({
                book: p.book, bookLabel: p.label, proId: p.proId,
                proName: n.proName || "", deptName: n.deptName || "", deptId: n.deptId || "",
                period: n.period || month, code, name: n.name,
                level: levelOf(code), parentCode: (parents.__codes || [])[parents.length - 1] || "",
                parentName: parents[parents.length - 1] || "",
                path: pathArr.join("\\"), money: Number(amt.toFixed(2)),
              });
              totalProj += amt;
            }
          }
          const childCodes = Object.assign([], parents.__codes || []);
          if (code) childCodes[parents.length] = code;
          const childParents = Object.assign([], pathArr);
          childParents.__codes = childCodes;
          walk(kids, childParents);
        }
      };
      const rootParents = [];
      rootParents.__codes = [];
      walk(tree, rootParents);
      if (!sampleTree && tree.some(n => JSON.stringify(n).includes(`"${p.proId}"`))) {
        sampleTree = tree; sampleMeta = { book: p.book, label: p.label, proId: p.proId, month };
      }
    }
    log(`- ${p.label}(${p.proId}) 累计 ${totalProj.toFixed(2)}`);
  }

  const out = {
    queriedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
    source: "易税·项目成本费用统计表（/prod-api/report/costStat/list）",
    start, end, months,
    projects: PROJECTS,
    subjectCount: Object.keys(subjects).length,
    rowCount: rows.length,
    subjects: Object.values(subjects).sort((a, b) => a.code.localeCompare(b.code)),
    rows,
    sample: sampleTree ? { meta: sampleMeta, tree: sampleTree } : null,
  };
  const w = core.writeJsonGuarded(path.join(DIR, "yishui_coststat.json"), out,
    { label: "yishui_coststat.json", maxShrink: (process.argv[2] || process.argv[3]) ? 0 : 0.1 });
  core.logRun({ task: "ys_coststat", status: "ok", rows: rows.length, msg: `backup=${w.backup || "-"}` });
  const byBook = {};
  for (const r of rows) byBook[r.bookLabel] = Number(((byBook[r.bookLabel] || 0) + r.money).toFixed(2));
  log(`完成：${rows.length} 条明细 / ${out.subjectCount} 个科目 → yishui_coststat.json`);
  log("按账簿合计：" + JSON.stringify(byBook));
  process.exit(0);
} catch (e) {
  log("FAILED: " + (e && e.message));
  core.logRun({ task: "ys_coststat", status: "fail", code: (e && e.code) || "", msg: String((e && e.message) || e).slice(0, 500) });
  process.exit(1);
}
