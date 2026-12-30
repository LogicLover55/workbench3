'use strict';
/**
 * OA 真实适配器（2026-12-02 封装接入）。
 * OA 的"暂存到草稿箱"不是普通 HTTP 请求，而是驱动浏览器自动化逐条填表提交——
 * 这是 2.1（workbench2/backend/services/transferService.js）一直在用的方式，脚本本身已经
 * vendor 化进了 workbench3/vendor/tool-a/（545 个文件，含 fill.js + lib_cdp.js + lib_data.js），
 * 不是本次新写的猜测代码。2.1 代码里硬编码的外部路径 <本地路径> 在这台电脑上不存在，
 * 这里改为指向项目自带的 vendor/tool-a 副本（path.join(cfg.root, 'vendor', 'tool-a')）。
 *
 * 边界（与 2.1 一致，不改变）：fill.js 自身的边界是"只暂存、不点提交"，提交永远由人在 OA 里做。
 *
 * send(request, ctx)：request.method 为 'BROWSER' 时（见 gateway/catalog.js 的 oaDef），
 *   request.body 是单条暂存数据（字段名与 fill.js 的 CSV 列对应，由 builders/oa.js 组装）。
 *   这里把单条 body 写成一行 CSV，调用 fill.js，解析 results/ 目录下最新匹配的结果文件。
 * readback(query, ctx)：query.kind === 'drafts' 时列出 OA 草稿箱当前内容（用于写前判重/写后核对）。
 *   草稿箱列表读取沿用 F-355 实测验证过的 Node 直连方式（UA 必须在 Cookie 之前）。
 *
 * 2026-12-02 已知局限（如实记录，未假装解决）：
 *   draftMatches（builders/oa.js）要求逐一比对 fields/main 里的每一个键（如转账通知单的
 *   项目/金额/摘要/款项类别/月份/日期 共 6 个键），但草稿箱列表页只给一句自动拼接的标题文本，
 *   能可靠正则提取的只有"金额"；项目名、摘要、月份混在自由文本里没有固定分隔符，强行拆分出来的
 *   值不可信，这里不去拆。后果：draftMatches 对这批数据几乎总会判定"不匹配"（因为多数键在草稿记录
 *   里是 null，不等于请求里的真实值）——这是故意的保守选择：宁可漏判"已有同草稿"而转人工去草稿箱
 *   肉眼核对，也不能错误判定"不存在"导致重复暂存，更不能错误判定"存在"而跳过该做的暂存。
 *   真正接入前，建议用一张已知的真实草稿核对这里解析出的 fdId/金额与页面是否一致。
 *   另外：没见过真实的"转账通知单"/"备用金补足"草稿样例（草稿箱里当前没有），这两种的表单关键词
 *   匹配是按 builders/oa.js 里的 form 常量名直接搜标题，未用真实样例验证。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { AdapterError } = require('../util');

const OA_HOST = 'www.oa.example.com';
const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const DRAFT_LIST_PATH = '/km/review/km_review_main/kmReviewMain.do?method=list&myflow=draff&pageno=1&rowsize=20';

function httpJson(url, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
function cdpSend(ws, method, params) {
  return new Promise(res => { const id = Math.floor(Math.random() * 1e9); const onmsg = e => { const m = JSON.parse(e.data); if (m.id === id) { ws.removeEventListener('message', onmsg); res(m); } }; ws.addEventListener('message', onmsg); ws.send(JSON.stringify({ id, method, params })); });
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

/** F-355 实测：document.cookie 读不到 HttpOnly 的 LtpaToken，必须用 CDP Network.getCookies */
async function getOaCookieHeader() {
  const tabs = await httpJson(`http://${CDP_HOST}:${CDP_PORT}/json`);
  const tab = tabs.find(t => t.type === 'page' && (t.url || '').includes(OA_HOST));
  if (!tab) throw new AdapterError('network', `未找到已打开的 OA 标签页（需要浏览器里有登录着 ${OA_HOST} 的标签页）`);
  return withWs(tab, async ws => {
    await cdpSend(ws, 'Network.enable', {});
    const r = await cdpSend(ws, 'Network.getCookies', { urls: [`http://${OA_HOST}/`] });
    const cookies = (r.result && r.result.cookies) || [];
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
  });
}

/** F-355 实测：请求头顺序 User-Agent 必须先于 Cookie 声明，否则 ECONNRESET / 被当成未登录 */
function oaGet(pathname, cookieHeader, timeout = 10000) {
  return new Promise(resolve => {
    const headers = { 'User-Agent': 'Mozilla/5.0', Cookie: cookieHeader };
    const req = http.get({ host: OA_HOST, port: 80, path: pathname, timeout, headers }, r => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => resolve({ status: r.statusCode, body: d }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.on('error', e => resolve({ error: e.message }));
  });
}

function csvEscape(s) { return /[",\n]/.test(String(s)) ? '"' + String(s).replace(/"/g, '""') + '"' : String(s); }

/**
 * 解析草稿箱列表页 HTML（2026-12-02 实测真实页面结构后实现，非猜测）。
 * 每条草稿是一个 <tr kmss_href="...fdId=XXXX">，标题（kmss_wordlength="50" 的 <td>）是一段
 * 自动拼接的文本，实测真实样例：
 *   【携程】差旅申请单-示例建工集团有限公司-...-示例人员F-2026-12-01
 *   项目借款凭单-【示例建工】示例客户A100MW风电项目-人工费借款-21546.00元【易税】--2026-12-01 15:03
 *   梅园新岭农林光互补光伏项目零星费用报销汇总单1398.15元【易税】-项目负责人-2026-11-29 18:33
 * 标题里能提取到的信号：表单名关键词（报销汇总/转账通知/备用金补足）+ 金额（N.NN元）。
 * 字段不全（见文件头部"已知局限"），不强行拆分不可信的值。
 */
function parseDraftListHtml(html) {
  const out = [];
  const trRe = /<tr\s+kmss_href="[^"]*fdId=([0-9a-f]+)">([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html))) {
    const fdId = m[1]; const block = m[2];
    const tdMatch = block.match(/<td kmss_wordlength="50">\s*([\s\S]*?)\s*<\/td>/);
    const title = tdMatch ? tdMatch[1].replace(/\s+/g, ' ').trim() : '';
    if (!title) continue;
    const amtMatch = title.match(/([\d,]+\.\d{2})元/);
    const amountCents = amtMatch ? Math.round(parseFloat(amtMatch[1].replace(/,/g, '')) * 100) : null;
    let form = null;
    if (title.includes('报销汇总')) form = '报销汇总';
    else if (title.includes('转账通知')) form = '转账通知单';
    else if (title.includes('备用金补足')) form = '备用金补足';
    out.push({ fdId, title, form, fields: { 金额: amountCents != null ? (amountCents / 100).toFixed(2) : null }, main: { 总金额: amountCents != null ? (amountCents / 100).toFixed(2) : null } });
  }
  return out;
}

/** 执行 fill.js 暂存一条，返回 {ok, fdId, url} 或 {ok:false, detail} */
function runFillJs(toolDir, nodeExe, csvLine, csvHeader, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const tmpCsv = path.join(toolDir, `_single_${Date.now()}.csv`);
    fs.writeFileSync(tmpCsv, '\ufeff' + csvHeader + '\n' + csvLine + '\n', 'utf8');
    const resultsDir = path.join(toolDir, 'results');
    const before = new Set(fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir) : []);
    execFile(nodeExe, [path.join(toolDir, 'fill.js'), tmpCsv], { cwd: toolDir, timeout: timeoutMs }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpCsv); } catch (e) { /* ignore */ }
      const out = String(stdout || '') + String(stderr || '');
      // 结果文件（权威）：results/ 下新出现的文件，取最新一条
      let rec = null;
      try {
        const after = fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir) : [];
        const newFiles = after.filter(f => !before.has(f) && /^结果_\d+\.json$/.test(f)).map(f => path.join(resultsDir, f));
        newFiles.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        if (newFiles.length) { const arr = JSON.parse(fs.readFileSync(newFiles[0], 'utf8')); rec = Array.isArray(arr) ? arr[0] : arr; }
      } catch (e) { /* 结果文件解析失败，兜底走 stdout */ }
      if (rec) return resolve(rec.ok ? { ok: true, fdId: rec.fdId, url: rec.url } : { ok: false, detail: Array.isArray(rec.bad) ? rec.bad.join(',') : (rec.save && rec.save.error) || 'fill.js 未成功暂存' });
      // 兜底：按 stdout 的 ✓/✗ 行判断
      if (/[✔✓]/.test(out)) return resolve({ ok: true, fdId: null, url: null, note: 'stdout 判定成功，未读到结果文件，fdId 需写后回读草稿箱确认' });
      if (err) return reject(new AdapterError('network', `fill.js 执行失败：${err.message}`));
      resolve({ ok: false, detail: '结果文件缺失且 stdout 未见成功标记（可能中断或未执行到）' });
    });
  });
}

function createOaRealAdapter(cfg) {
  const toolDir = path.join(cfg.root, 'vendor', 'tool-a');
  const nodeExe = path.join(cfg.root, 'bin', 'node.exe');
  return {
    kind: 'real', target: 'oa',
    async send(request) {
      if (!request || request.method !== 'BROWSER' || !request.body) throw new AdapterError('rejected', 'OA 请求缺 body（需要 builders/oa.js 组装的暂存字段）');
      if (!fs.existsSync(path.join(toolDir, 'fill.js'))) throw new AdapterError('rejected', `OA 暂存脚本不存在：${toolDir}\\fill.js（vendor 目录未部署或被移动）`);
      const b = request.body;
      // CSV 列与 2.1 transferService.js#buildCsv 保持一致：项目,金额,摘要,款项类别,月份,日期
      const header = '项目,金额,摘要,款项类别,月份,日期';
      const amt = typeof b.amountCents === 'number' ? (b.amountCents / 100).toFixed(2) : String(b.amount || '');
      const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
      const line = [b.projectLabel, amt, csvEscape(b.summary || ''), b.kind || '其他', b.month || '', b.issueDate || today].join(',');
      const r = await runFillJs(toolDir, nodeExe, line, header);
      if (!r.ok) throw new AdapterError('rejected', `OA 暂存失败：${r.detail || '未知原因'}`);
      return { ok: true, fdId: r.fdId, url: r.url, note: r.note };
    },
    async readback(query) {
      if (query.kind === 'drafts') {
        const cookie = await getOaCookieHeader();
        const r = await oaGet(DRAFT_LIST_PATH, cookie);
        if (r.error) throw new AdapterError('network', `OA 草稿箱读取失败：${r.error}`);
        if (r.status !== 200) throw new AdapterError('network', `OA 草稿箱返回 HTTP ${r.status}（可能登录态失效）`);
        return parseDraftListHtml(r.body || '');
      }
      throw new AdapterError('network', `OA 适配器不支持回读 kind=${query.kind}`);
    },
  };
}

module.exports = { createOaRealAdapter, parseDraftListHtml };
