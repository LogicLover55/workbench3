#!/usr/bin/env node
/**
 * OA 单据表单结构解析（蓝凌 EKP，借 Chrome 9222 会话）
 *
 * 原理：详情页 HTML 里只有少数字段有 value（计算字段、明细行是 JS 渲染的），
 *      所以在 OA 页面内建一个隐藏 iframe 真实渲染详情，再读 [flagid] 节点的值，
 *      同时从页面内嵌的字段定义 JSON 取 name→label 映射，得到「字段名 → 值」的完整结构。
 *
 * 输出：data/oa_form.json
 *   { fetchedAt, forms: { fdId: { docNo, title, project, category, amount, amountField,
 *                                 amountSource, fields: { label: value } } } }
 *
 * 用法：
 *   node oa_form_fetch.js                 # 只补「需要记账但金额取不到」的单据（增量，已缓存跳过）
 *   node oa_form_fetch.js --force         # 忽略缓存，重解析目标集
 *   node oa_form_fetch.js --fd=xxx,yyy    # 指定 fdId
 *   node oa_form_fetch.js --project=<账簿键> --limit=20
 *   node oa_form_fetch.js --all-missing   # 所有项目（含「其他」）
 */
const fs = require("fs");
const path = require("path");
const http = require("http");
const { scopeBooks } = require("../../domain/rules/bookScope");

const D = path.join(__dirname, "data");
const OUT = path.join(D, "oa_form.json");
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(D, f), "utf-8")); } catch (e) { return d; } };

const argv = process.argv.slice(2);
const argOf = (k, def) => { const a = argv.find(x => x.startsWith("--" + k + "=")); return a ? a.split("=").slice(1).join("=") : def; };
const has = (k) => argv.includes("--" + k);

const FORCE = has("force");
const FD_ARG = argOf("fd", "");
const PROJECT = argOf("project", "");
const LIMIT = Number(argOf("limit", "0")) || 0;
const ALL_MISSING = has("all-missing");
// 按单号前缀/正则批量解析（如 --docno=^CLSQD 解析全部携程申请单），不受「是否缺金额」限制
const DOCNO = argOf("docno", "");
// 并发渲染数（默认 1=逐条；批量解析时设 3~4 提速）
const CONCURRENCY = Math.max(1, Number(argOf("concurrency", "1")) || 1);

// ---------- 中文大写金额 → 数字 ----------
const CN_DIGIT = { 零: 0, 壹: 1, 贰: 2, 叁: 3, 肆: 4, 伍: 5, 陆: 6, 柒: 7, 捌: 8, 玖: 9 };
const CN_UNIT = { 拾: 10, 佰: 100, 仟: 1000 };
function cnAmount(s) {
  const str = String(s || "").replace(/[人民币元整角分圆]/g, "").trim();
  if (!str) return null;
  let total = 0, section = 0, num = 0, seen = false;
  for (const ch of str) {
    if (CN_DIGIT[ch] != null) { num = CN_DIGIT[ch]; seen = true; }
    else if (CN_UNIT[ch]) { section += (num || 1) * CN_UNIT[ch]; num = 0; seen = true; }
    else if (ch === "万") { section = (section + num) * 10000; total += section; section = 0; num = 0; seen = true; }
    else if (ch === "亿") { total = (total + section + num) * 100000000; section = 0; num = 0; seen = true; }
  }
  const v = total + section + num;
  return seen && v > 0 ? v : null;
}
function toNum(v) {
  const s = String(v == null ? "" : v).replace(/[,，\s元]/g, "");
  const m = s.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

// ---------- 按类目/单号取本单金额 ----------
// 携程差旅申请单：金额取 OA 单据的「收款总金额」（= 补助总金额 + 个人差旅支付总金额）。
// 这类单是公司直接支付，不存在个人垫付；订票明细里的「个人垫付金额」不参与计算。
function chengjiAmount(fieldsMap) {
  for (const key of ["收款总金额", "补助总金额", "总金额合计"]) {
    const v = toNum(fieldsMap[key]);
    if (v != null) return { amount: v, field: key, source: "携程规则" };
  }
  return { amount: null, field: "", source: "携程规则" };
}
function amountOf(t, main, fieldsMap, tables) {
  if (/^CLSQD/i.test(t.docNo || "")) return chengjiAmount(fieldsMap);
  return pickAmount(main);
}

// ---------- 从字段里挑「本单金额」 ----------
// 排除：累计/历史/目前/在途/已冲/剩余/余额/税率/单价/数量/税额/大写（都不是本次发生额）
const BAD_LABEL = /累计|历史|目前|在途|已冲|冲账|剩余|余额|税率|单价|数量|税额|含税单价|大写|本次可/;
// 优先级：从最具体到最宽泛
const AMOUNT_ORDER = [
  /^本次结算总金额/,
  /^本次申请进度款金额/,
  /^本次结算金额/,
  /^本次付款金额/,
  /^本次借款金额/,
  /^本次报销金额/,
  /^收款总金额/,
  /^收款金额合计/,
  /^报销金额/,
  /^付款金额/,
  /^借款金额/,
  /^本次.*金额/,
  /金额合计/,
  /^合计/,
  /^价税合计/,
  /含税金额/,
  /金额/,
];
function pickAmount(fields) {
  // fields: [{name, label, value}]；主表字段 name 不含「.」
  const main = fields.filter(f => f.label && !/\./.test(f.name));
  const titled = main.filter(f => /金额|合计|价款|价税|本金/.test(f.label));
  const usable = titled.filter(f => !BAD_LABEL.test(f.label));
  for (const re of AMOUNT_ORDER) {
    // 同一优先级下可能有多个字段（如「总金额合计」为 0、「订票总金额」有值），逐个试，取第一个 >0 的
    for (const hit of usable.filter(f => re.test(f.label))) {
      const n = toNum(hit.value);
      if (n != null && n > 0) return { amount: n, field: hit.label, source: "字段" };
    }
  }
  // 兜底：大写金额
  const cnField = main.find(f => /大写/.test(f.label) && cnAmount(f.value) != null);
  if (cnField) return { amount: cnAmount(cnField.value), field: cnField.label, source: "大写反解" };
  return null;
}

// ---------- CDP ----------
const tabs = () => new Promise((res, rej) => {
  http.get({ host: "127.0.0.1", port: 9222, path: "/json" }, r => {
    let d = ""; r.on("data", c => d += c); r.on("end", () => res(JSON.parse(d)));
  }).on("error", rej);
});

function exprFor(fdId, waitMs) {
  return `(async function(){
    var f=document.createElement('iframe');
    f.style.cssText='position:fixed;left:-9999px;top:0;width:1400px;height:1000px;border:0';
    f.src='/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${fdId}';
    document.body.appendChild(f);
    await new Promise(function(res){ f.onload=res; setTimeout(res, 15000); });
    await new Promise(function(res){ setTimeout(res, ${waitMs}); });
    var d=f.contentDocument;
    if(!d){ try{f.remove();}catch(e){} return {error:'no document'}; }
    var html=d.documentElement.innerHTML;
    var defs={}, m;
    var re=/\\{"name":"((?:fd_[0-9a-f]+)(?:\\.[a-z_0-9]+)?)","label":"([^"]*)"/g;
    while((m=re.exec(html))) defs[m[1]]=m[2];
    function extractApproval(win){
      var found=[];
      (function walk(w){
        try{
          var dd=w.document; if(!dd) return;
          var tabs=[].slice.call(dd.querySelectorAll('table'));
          for(var i=0;i<tabs.length;i++){
            var tb=tabs[i];
            if(!tb.rows||!tb.rows.length) continue;
            var h=(tb.rows[0].innerText||'').replace(/\\s+/g,'');
            if(h.indexOf('节点名称')>=0 && h.indexOf('操作者')>=0){
              found=[].slice.call(tb.rows).map(function(tr){
                return [].slice.call(tr.cells).map(function(c){return (c.innerText||'').replace(/\\s+/g,' ').trim();});
              }).filter(function(r){return r.length>=4 && /^\\d{4}-\\d{2}-\\d{2}/.test(r[0]);})
                .map(function(r){return {time:r[0], node:r[1], who:r[2], action:r[3], note:(r[4]||'').replace(/\\s+/g,' ').trim()};});
              return;
            }
          }
          for(var j=0;j<w.frames.length;j++){ if(found.length) return; walk(w.frames[j]); }
        }catch(e){}
      })(win);
      return found;
    }
    var out=[], sub=[];
    d.querySelectorAll('[flagid]').forEach(function(n){
      var k=n.getAttribute('flagid');
      var v=(n.value!=null&&n.value!=='')?n.value:(n.innerText||n.textContent||'');
      v=String(v).trim().replace(/\\s+/g,' ');
      if(!v||v.indexOf('RestXFormFieldStyleById')>=0||v.indexOf('Com_IncludeFile')>=0) return;
      var mm=k.match(/^(.*?)\\.(\\d+)\\.(.*)$/);
      if(mm){ var base=mm[1]+'.'+mm[3]; sub.push([base, Number(mm[2]), defs[base]||'', v.slice(0,120)]); }
      else out.push([k, defs[k]||'', v.slice(0,120)]);
    });
    var title=(d.title||'').slice(0,120);
    var approval=extractApproval(f.contentWindow);
    try{f.remove();}catch(e){}
    return {main:out, sub:sub, approval:approval, title:title};
  })()`;
}

// 批量渲染（并发 N 个 iframe，一次 CDP 调用返回 N 条）
function exprForBatch(fdIds, waitMs) {
  return `(async function(){
    var ids=${JSON.stringify(fdIds)};
    function sleep(ms){return new Promise(function(r){setTimeout(r,ms)});}
    function one(fd){
      return (async function(){
        var f=document.createElement('iframe');
        f.style.cssText='position:fixed;left:-9999px;top:0;width:1400px;height:1000px;border:0';
        f.src='/km/review/km_review_main/kmReviewMain.do?method=view&fdId='+fd;
        document.body.appendChild(f);
        await new Promise(function(res){ f.onload=res; setTimeout(res, 15000); });
        await sleep(${waitMs});
        var d=f.contentDocument;
        if(!d){ try{f.remove();}catch(e){} return {fd:fd, fields:[]}; }
        var html=d.documentElement.innerHTML;
        var defs={}, m;
        var re=/\\{"name":"((?:fd_[0-9a-f]+)(?:\\.[a-z_0-9]+)?)","label":"([^"]*)"/g;
        while((m=re.exec(html))) defs[m[1]]=m[2];
        function extractApproval(win){
          var found=[];
          (function walk(w){
            try{
              var dd=w.document; if(!dd) return;
              var tabs=[].slice.call(dd.querySelectorAll('table'));
              for(var i=0;i<tabs.length;i++){
                var tb=tabs[i];
                if(!tb.rows||!tb.rows.length) continue;
                var h=(tb.rows[0].innerText||'').replace(/\\s+/g,'');
                if(h.indexOf('节点名称')>=0 && h.indexOf('操作者')>=0){
                  found=[].slice.call(tb.rows).map(function(tr){
                    return [].slice.call(tr.cells).map(function(c){return (c.innerText||'').replace(/\\s+/g,' ').trim();});
                  }).filter(function(r){return r.length>=4 && /^\\d{4}-\\d{2}-\\d{2}/.test(r[0]);})
                    .map(function(r){return {time:r[0], node:r[1], who:r[2], action:r[3], note:(r[4]||'').replace(/\\s+/g,' ').trim()};});
                  return;
                }
              }
              for(var j=0;j<w.frames.length;j++){ if(found.length) return; walk(w.frames[j]); }
            }catch(e){}
          })(win);
          return found;
        }
        var out=[], sub=[];
        d.querySelectorAll('[flagid]').forEach(function(n){
          var k=n.getAttribute('flagid');
          var v=(n.value!=null&&n.value!=='')?n.value:(n.innerText||n.textContent||'');
          v=String(v).trim().replace(/\\s+/g,' ');
          if(!v||v.indexOf('RestXFormFieldStyleById')>=0||v.indexOf('Com_IncludeFile')>=0) return;
          var mm=k.match(/^(.*?)\\.(\\d+)\\.(.*)$/);
          if(mm){ var base=mm[1]+'.'+mm[3]; sub.push([base, Number(mm[2]), defs[base]||'', v.slice(0,120)]); }
          else out.push([k, defs[k]||'', v.slice(0,120)]);
        });
        var approval=extractApproval(f.contentWindow);
        try{f.remove();}catch(e){}
        return {fd:fd, main:out, sub:sub, approval:approval};
      })();
    }
    return await Promise.all(ids.map(one));
  })()`;
}

// ---------- 目标集 ----------
function voucherIndexes(registry, readIndex = read) {
  const books = scopeBooks(registry);
  if (!books.length) throw new Error("没有启用的账簿，无法读取 NCC 索引");
  const idx = {};
  for (const key of books) {
    const index = readIndex(`ncc_index_${key}.json`, null);
    if (index && index.vouchers) idx[key] = index.vouchers;
  }
  return idx;
}

function targets() {
  const oa = read("oa_done.json", { rows: [] });
  const rows = (oa.rows || []).map(r => ({ ...r }));
  const cache = read("oa_form.json", { forms: {} });
  const forms = cache.forms || {};

  if (FD_ARG) {
    const ids = FD_ARG.split(",").map(s => s.trim()).filter(Boolean);
    return ids.map(id => rows.find(r => r.fdId === id) || { fdId: id, docNo: "", title: "" });
  }

  // 按单号批量（携程申请单等）：不看金额是否已有，全量解析
  if (DOCNO) {
    const re = new RegExp(DOCNO);
    let items = rows.filter(r => re.test(r.docNo || "")).map(r => ({
      fdId: r.fdId, docNo: r.docNo, title: r.title, project: r.project || "", category: r.category || "",
    }));
    if (PROJECT) items = items.filter(x => x.project === PROJECT);
    if (!FORCE) items = items.filter(x => !forms[x.fdId]);
    return LIMIT ? items.slice(0, LIMIT) : items;
  }

  // 用 oa_view 的判定口径筛「需要记账且金额取不到」
  const idx = voucherIndexes(require("../../app/config").load().books);
  let items = [];
  try {
    const oaView = require("./oa_view.js");
    const merged = oaView.build(idx);
    for (const [pk, p] of Object.entries(merged.projects || {})) {
      for (const c of oaView.CATS) {
        if (c.noStatus) continue;
        for (const x of (p[c.key] || [])) {
          if (x.noMatch) continue;
          if (x.amount != null && !has("all-missing")) continue;
          if (PROJECT && pk !== PROJECT) continue;
          if (!PROJECT && ["其他", "unknown"].includes(pk) && !ALL_MISSING) continue;
          items.push({ fdId: x.fdId, docNo: x.docNo, title: x.title, project: pk, category: c.key, hasAmount: x.amount != null });
        }
      }
    }
  } catch (e) {
    console.error("⚠️ 走 oa_view 判定失败，回退为「全部已办结」:", e.message);
    items = rows.map(r => ({ fdId: r.fdId, docNo: r.docNo, title: r.title, project: r.project || "", category: r.category || "" }));
  }

  if (!FORCE) items = items.filter(x => !forms[x.fdId]);
  return LIMIT ? items.slice(0, LIMIT) : items;
}

// ---------- 主流程 ----------
async function main() {
  const list = targets();
  console.log(`待解析 ${list.length} 条${FORCE ? "（强制重解析）" : ""}`);
  if (!list.length) return;

  const cache = read("oa_form.json", { forms: {} });
  cache.forms = cache.forms || {};

  const list2 = await tabs();
  const tab = list2.find(t => t.type === "page" && (t.url || "").includes("oa.example.com"));
  if (!tab) throw new Error("未找到 OA 标签页，请先在 Chrome 登录 OA（www.oa.example.com）");
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP WebSocket 连接失败")); });
  let id = 0; const pend = new Map();
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); } };

  let ok = 0, noAmt = 0, fail = 0, i = 0;
  const handle = (t, v) => {
    const fields = (v.main || []).map(([name, label, value]) => ({ name, label, value }));
    const fieldsMap = {};
    for (const f of fields) if (f.label) fieldsMap[f.label] = f.value;

    // 子表：flagid 形如 fd_parent.<行号>.fd_child → 按「表名.字段」聚成行数组
    const tables = {};
    for (const [base, row, label, value] of (v.sub || [])) {
      if (!label) continue;
      const tname = label.split(".")[0] || base;
      tables[tname] = tables[tname] || [];
      tables[tname][row] = tables[tname][row] || {};
      tables[tname][row][label.replace(/^[^.]+\./, "")] = value;
    }
    for (const k of Object.keys(tables)) tables[k] = tables[k].filter(Boolean);

    const amt = amountOf(t, fields, fieldsMap, tables);

    cache.forms[t.fdId] = {
      docNo: t.docNo || "", title: t.title || "", project: t.project || "", category: t.category || "",
      amount: amt ? amt.amount : null,
      amountField: amt ? amt.field : "",
      amountSource: amt ? amt.source : "",
      fields: fieldsMap,
      tables,
      approval: (v.approval || []),
      fetchedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
    };
    if (amt) { ok++; process.stderr.write(`  ✓ ${t.docNo || t.fdId} → ${amt.amount}（${amt.field}）\n`); }
    else { noAmt++; process.stderr.write(`  ○ ${t.docNo || t.fdId} 未识别到金额字段\n`); }
  };

  if (CONCURRENCY > 1) {
    for (let s = 0; s < list.length; s += CONCURRENCY) {
      const batch = list.slice(s, s + CONCURRENCY);
      let res = null;
      for (let attempt = 1; attempt <= 2 && !res; attempt++) {
        const r = await send("Runtime.evaluate", {
          expression: exprForBatch(batch.map(x => x.fdId), attempt === 1 ? 1500 : 3500),
          awaitPromise: true, returnByValue: true, timeout: 90000,
        });
        const val = r && r.result && r.result.value;
        if (Array.isArray(val) && val.some(x => x && x.main && x.main.length)) res = val;
      }
      const byFd = {};
      for (const x of (res || [])) if (x && x.fd) byFd[x.fd] = x;
      for (const t of batch) {
        i++;
        const v = byFd[t.fdId];
        if (!v || !v.main || !v.main.length) { fail++; process.stderr.write(`  ✗ 渲染失败 ${t.docNo || t.fdId}\n`); continue; }
        handle(t, v);
      }
      fs.writeFileSync(OUT, JSON.stringify(cache, null, 1), "utf-8");
      process.stderr.write(`  … ${Math.min(s + CONCURRENCY, list.length)}/${list.length}\n`);
    }
  } else {
  for (const t of list) {
    i++;
    let v = null;
    for (let attempt = 1; attempt <= 2 && !v; attempt++) {
      const r = await send("Runtime.evaluate", { expression: exprFor(t.fdId, attempt === 1 ? 2000 : 3500), awaitPromise: true, returnByValue: true, timeout: 30000 });
      const val = r && r.result && r.result.value;
      if (val && val.main && val.main.length) v = val;
    }
    if (!v) { fail++; process.stderr.write(`  ✗ 渲染失败 ${t.docNo || t.fdId}\n`); continue; }
    handle(t, v);
    if (i % 5 === 0) fs.writeFileSync(OUT, JSON.stringify(cache, null, 1), "utf-8");
  }
  }
  ws.close();

  cache.fetchedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
  fs.writeFileSync(OUT, JSON.stringify(cache, null, 1), "utf-8");
  console.log(`\n✅ 解析完成：取到金额 ${ok} 条，无金额字段 ${noAmt} 条，失败 ${fail} 条 → ${path.basename(OUT)}（累计 ${Object.keys(cache.forms).length} 条）`);
}

if (require.main === module) main().catch(e => { console.error("❌", e.message); process.exit(1); });
module.exports = { voucherIndexes };
