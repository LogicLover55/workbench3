'use strict';
/**
 * OA 报销单「发票明细」抓取（纯 HTTP，2026-12-09 新建）
 *
 * 来源：2026-09-11-11-00-53/.reim_ref/reimburse_v3.js#parseInvoices（已验证，228 单跑通）。
 * 该文件证明四类报销单的发票明细（fdInovices_Form / fdTripInovices_Form）全部在详情接口
 * 的 HTML 里服务端渲染，**不需要 CDP 渲染 iframe**：一次 GET 1.5s 拿全，比附件抓取快一个量级。
 *
 * 为什么需要它：3.0 的挂票路径只有「易税 keep_no 关联」与「附件 OCR」两条，报销单的票通常
 * 既没在易税填单据号、附件名又常含「明细」被黑名单挡掉 → 永远拿不到票 → 卡在「待补票」。
 *
 * 用法：
 *   node backend/fetchers/v1/oa_reimb_inv_fetch.js --fd=<fdId1>,<fdId2>   # 抓指定单据
 *   node backend/fetchers/v1/oa_reimb_inv_fetch.js --out=<path>           # 指定输出
 *
 * 输出：{ fetchedAt, count, items: { <fdId>: { docNo, invoices:[...] } }, errors: [...] }
 * 只读 OA，不写库。写库由 localwrite/oa_reimb_invoices.js 负责。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const BASE_HOST = 'www.oa.example.com';
const ROOT = path.join(__dirname, '..', '..', '..');
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.WB3_REIMB_CONC || 4)));

const arg = (k, dft = null) => {
  const hit = process.argv.slice(2).find(x => x.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : dft;
};
const OUT = arg('out') || path.join(ROOT, 'data', 'oa_reimb_inv.json');
const FDS = String(arg('fd', '')).split(',').map(s => s.trim()).filter(Boolean);

// ---------------------------------------------------------------- 基础

function getJson(p) {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222' + p, r => {
      let d = ''; r.on('data', c => (d += c));
      r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

/** 从调试 Chrome 借 OA 会话 Cookie（与 reimburse_v3.js#getCookie 同法） */
async function getCookie() {
  const tabs = await getJson('/json');
  const t = tabs.filter(x => x.type === 'page').find(p => (p.url || '').includes(BASE_HOST));
  if (!t) throw new Error('未找到已登录的 OA 标签页（Chrome 9222 需开着 OA）');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  const pend = new Map(); let id = 0;
  const send = (m, p) => new Promise((res, rej) => { const mid = ++id; pend.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method: m, params: p || {} })); });
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } };
  await send('Network.enable');
  const c = await send('Network.getCookies', { urls: [`http://${BASE_HOST}/`] });
  ws.close();
  return (c.cookies || []).map(x => `${x.name}=${x.value}`).join('; ');
}

function req(p, cookie, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const r = http.request({ hostname: BASE_HOST, port: 80, path: p, method: 'GET', timeout,
      headers: { Cookie: cookie, 'User-Agent': 'Mozilla/5.0 (wb3 reimb inv)' } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    r.on('timeout', () => r.destroy(new Error('详情页超时')));
    r.on('error', reject); r.end();
  });
}

const stripTags = s => String(s || '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- 解析（原样取自 reimburse_v3.js）

/**
 * 解析发票明细行（fdInovices_Form / fdTripInovices_Form）
 * ⚠️ 这段正则来自 2026-09-11 已验证脚本，除字段外不做任何改写。
 */
function parseInvoices(h) {
  const invoices = [];
  const knownFields = ['accountDetailCostId', 'amountTax', 'billingDate', 'fdDepart', 'fdDestination', 'fdDriver', 'fdEndTime', 'fdInvoiceType', 'fdManCount', 'fdRealAmount', 'fdSeat', 'fdStartTime', 'fdTrainNum', 'fdTripCount', 'fdVehicle', 'invoiceNumber', 'invoiceType', 'totalAmount', 'totalTax'];
  for (const m of h.matchAll(new RegExp(`_xform_(fd[A-Za-z]*Inovices_Form)\\[(\\d+)\\]\\.(${knownFields.join('|')})"[^>]*>([\\s\\S]*?)</div>`, 'g'))) {
    const [, tbl, idx, field, inner] = m;
    const row = (invoices[+idx] = invoices[+idx] || { _tbl: tbl });
    let v = clean(stripTags(inner));
    if (field === 'invoiceNumber') {
      // 发票号码外层的易税链接
      const seg = h.slice(Math.max(0, m.index - 400), m.index);
      const lk = seg.match(/data-href="([^"]*sjInvoiceBaseInfo[^"]*fdId=([0-9a-f]{32}))"/);
      if (lk) { v = clean(stripTags(inner)); row.ysUrl = lk[1].replace(/&amp;/g, '&'); row.ysFdId = lk[2]; }
    }
    row[field] = v;
  }
  return invoices.filter(Boolean);
}

function labelMapOf(h) {
  const map = {};
  for (const m of h.matchAll(/"name":"([^"]+)","label":"([^"]+)"/g)) if (!(m[1] in map)) map[m[1]] = m[2];
  return map;
}

function docNoOf(h) {
  const direct = (h.match(/name="fdNumber"\s+value="([^"]+)"/) || [])[1];
  if (direct) return clean(direct);
  const labels = labelMapOf(h);
  for (const m of h.matchAll(/<xformflag[^>]*property='extendDataFormInfo\.value\(([^)]+)\)'[^>]*>([\s\S]*?)<\/xformflag>/g)) {
    const lb = labels[m[1]];
    if ((lb === '单据编码' || lb === '单据编号') && clean(stripTags(m[2]))) return clean(stripTags(m[2]));
  }
  return '';
}

async function fetchOne(fdId, cookie) {
  const h = await req(`/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${fdId}`, cookie);
  if (h.length < 5000) throw new Error(`详情页过小（${h.length}B），可能未登录`);
  return { docNo: docNoOf(h), invoices: parseInvoices(h), bytes: h.length };
}

// ---------------------------------------------------------------- 主流程

async function main() {
  if (!FDS.length) { console.error('缺少 --fd=<fdId,...>'); process.exit(2); }
  const t0 = Date.now();
  const cookie = await getCookie();
  const items = {}, errors = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < FDS.length) {
      const fd = FDS[cursor++];
      try { items[fd] = await fetchOne(fd, cookie); }
      catch (e) { errors.push({ fd, error: String(e.message || e).slice(0, 200) }); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, FDS.length) }, worker));

  const count = Object.values(items).reduce((s, x) => s + (x.invoices || []).length, 0);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    count, docs: Object.keys(items).length, items, errors,
  }, null, 1), 'utf8');
  console.log(`抓取 ${Object.keys(items).length}/${FDS.length} 单，发票明细 ${count} 行，错误 ${errors.length}，${Date.now() - t0}ms`);
  if (errors.length) for (const e of errors.slice(0, 5)) console.log('  ERR', e.fd.slice(0, 8), e.error);
  process.exit(0);
}

main().catch(e => { console.error('ERR: ' + (e.message || e)); process.exit(1); });
