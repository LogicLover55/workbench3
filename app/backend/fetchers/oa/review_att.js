'use strict';
/**
 * 3.0 原生：下载「流程单据」（kmReviewMain，如携程对公差旅 XCCLRZBX）的附件（只读）
 *
 * 原实现：legacy/v2_workbench2/tools/fetch_review_att.js（2026-12-17 Phase 3 原生化）
 * 流程单据附件区是 JS 渲染（attachmentObject_fd_xxx_<fdId>），静态 HTML 只有 loading 空壳：
 * 每单新开一个 CDP 标签页等渲染（约 7s），遍历 window 里 attachmentObject* 的 fileList，再带 cookie 下载。
 * 输出：app/data/oa/review_att/<docNo>/<文件名>
 *
 * 用法：node backend/fetchers/oa/review_att.js <docNo...> [--out-dir=…] [--done=…] [--wait=7000]
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { CDP_HOST, CDP_PORT, OA_HOST, getOaCookie } = require('./client');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_DONE = path.join(OA_DATA, 'oa_done.json');
const DEFAULT_DIR = path.join(OA_DATA, 'review_att');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 在页面内收集附件清单（与旧脚本表达式一致） */
const ATT_EXPR = `(function(){
  var out=[];
  for(var k in window){
    if(k.indexOf('attachmentObject')!==0) continue;
    try{ var o=window[k]; if(o&&o.fileList) out=out.concat((o.fileList||[]).map(function(f){return {name:f.name,fdId:f.fdId}})); }catch(e){}
  }
  return JSON.stringify(out);
})()`;

/** 附件文件名修正：无 name 时取 content-disposition；Chrome 下载头的 ISO-8859-1 乱码转 UTF-8 */
function fixName(name, headers) {
  let n = name || 'attachment.bin';
  if (!name && headers && headers['content-disposition']) {
    try { n = decodeURIComponent(/filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(headers['content-disposition'])[1].replace(/"/g, '')); } catch (e) { /* keep */ }
  }
  // 文件名里出现 U+0080–U+00FF 的字符时，按 latin1→utf8 还原（Chrome 下载头是 ISO-8859-1 编码的 UTF-8 字节）
  if (/[\u0080-\u00FF]/.test(n)) {
    try {
      const fixed = Buffer.from(n, 'latin1').toString('utf8');
      if (fixed && !fixed.includes('\uFFFD') && Buffer.from(fixed, 'utf8').toString('latin1') === n) n = fixed;
    } catch (e) { /* keep */ }
  }
  return n;
}

function downloadBinary(pathUrl, cookie) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: OA_HOST, port: 80, path: pathUrl, headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie } }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ headers: res.headers, buf: Buffer.concat(ch) }));
    }).on('error', reject);
  });
}

async function cdpNew(url) {
  const r = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' });
  return r.json();
}
async function cdpClose(id) {
  try { await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/close/` + id); } catch (e) { /* ignore */ }
}

/** 打开一个 CDP 标签页执行 fn(send)，用完关闭 */
async function withTab(url, fn, waitMs) {
  const tab = await cdpNew(url);
  try {
    await sleep(waitMs || 7000);
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP WebSocket 连接失败')); });
    let id = 0;
    const pend = new Map();
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const send = (method, params) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
    try { return await fn(send, tab); } finally { try { ws.close(); } catch (e) { /* ignore */ } }
  } finally { await cdpClose(tab.id); }
}

/**
 * 下载流程单据附件
 * @param {{docNos:string[], done?:string, doneData?:object, outDir?:string, cookie?:string, waitMs?:number, log?:Function, withTabImpl?:Function}} opt
 */
async function fetchReviewAtt(opt = {}) {
  const log = opt.log || (() => {});
  const docNos = opt.docNos || [];
  if (!docNos.length) return [];
  const done = opt.doneData || JSON.parse(fs.readFileSync(opt.done || DEFAULT_DONE, 'utf-8'));
  const outDir = opt.outDir || DEFAULT_DIR;
  const cookie = opt.cookie || await getOaCookie();
  const waitMs = opt.waitMs || 7000;
  const tabFn = opt.withTabImpl || withTab;
  const dl = opt.downloadImpl || downloadBinary;
  const results = [];

  for (const docNo of docNos) {
    const row = (done.rows || []).find((r) => r.docNo === docNo);
    if (!row) { log(`${docNo} ⚠️ 已办列表里没有`); continue; }
    const url = `http://${OA_HOST}/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${row.fdId}`;
    const files = await tabFn(url, async (send) => {
      const r = await send('Runtime.evaluate', { expression: ATT_EXPR, returnByValue: true });
      return JSON.parse((r && r.result && r.result.result && r.result.result.value) || '[]');
    }, waitMs);
    if (!files.length) { log(`${docNo} ⚠️ 没有附件`); continue; }
    const dir = path.join(outDir, docNo);
    fs.mkdirSync(dir, { recursive: true });
    const saved = [];
    for (const f of files) {
      const { headers, buf } = await dl(`/sys/attachment/sys_att_main/sysAttMain.do?method=download&fdId=${f.fdId}`, cookie);
      const name = fixName(f.name, headers);
      fs.writeFileSync(path.join(dir, name), buf);
      saved.push({ name, bytes: buf.length });
      log(`${docNo} ✅ ${name}（${buf.length} 字节）`);
    }
    results.push({ docNo, files: saved });
  }
  return results;
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return {
    docNos: args.filter((a) => !a.startsWith('--')),
    outDir: val('out-dir'), done: val('done'), waitMs: val('wait') ? Number(val('wait')) : 7000,
  };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.docNos.length) { console.log('用法: node backend/fetchers/oa/review_att.js <docNo...>'); process.exit(0); }
  fetchReviewAtt({ ...a, log: (m) => console.log(m) })
    .catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { ATT_EXPR, fixName, withTab, fetchReviewAtt, parseArgs, DEFAULT_DIR, DEFAULT_DONE };
