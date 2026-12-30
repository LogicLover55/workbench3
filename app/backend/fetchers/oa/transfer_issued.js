'use strict';
/**
 * 3.0 原生：抓「已发起的转账通知单」明细 → 已发起台账（只读）
 *
 * 原实现：legacy/v2_workbench2/tools/fetch_transfer_issued.js（2026-12-17 Phase 3 原生化）
 * 从 OA 已办列表里挑 ZZTZD 单，逐张抓详情页解析：项目/期间/类别/金额/作废状态 → 台账。
 * 输出：app/data/oa/transfer_issued.json { generatedAt, since, count, items }
 *
 * 用法：node backend/fetchers/oa/transfer_issued.js [--since=2026-06-01] [--all] [--out=…] [--done=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { getOaCookie, oaGet } = require('./client');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_DONE = path.join(OA_DATA, 'oa_done.json');
const DEFAULT_OUT = path.join(OA_DATA, 'transfer_issued.json');

const clean = (s) => String(s == null ? '' : s)
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ').trim();
const num = (s) => {
  const t = String(s == null ? '' : s).replace(/[,，\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

function tablesOf(html) {
  const out = [];
  const tre = /<table[\s\S]*?<\/table>/gi;
  let m;
  while ((m = tre.exec(String(html || '')))) {
    const rows = [];
    const rre = /<tr[\s\S]*?<\/tr>/gi;
    let r;
    while ((r = rre.exec(m[0]))) {
      const cells = [];
      const cre = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let c;
      while ((c = cre.exec(r[0]))) cells.push(clean(c[1]));
      if (cells.filter((x) => x).length) rows.push(cells);
    }
    if (rows.length > 1) out.push(rows);
  }
  return out;
}

/** 从转账单详情页解析出业务字段（纯函数，口径逐字照搬旧脚本） */
function parseTransfer(html, docNo, createTime, title) {
  const tables = tablesOf(html);
  // 业务表 = 含「款项内容」或「转账金额」的那张
  const t = tables.find((x) => x.some((r) => r.join('|').includes('款项内容')))
    || tables.find((x) => x.some((r) => r.join('|').includes('转账金额')));
  if (!t) return null;

  const flat = t.map((r) => r.join('|')).join('\n');
  const head = t.find((r) => r.includes('款项内容'));
  const pick = (re) => (flat.match(re) || [])[1] || '';

  // 填制单位 / 签发单位（两个都记，签发单位更稳）
  const payUnit = t.find((r) => r[0] === '填制单位') ? (t.find((r) => r[0] === '填制单位')[1] || '') : pick(/填制单位\|([^|\n]+)/);
  const signRow = t.find((r) => r.includes('签发单位'));
  const signUnit = signRow ? signRow[signRow.indexOf('签发单位') + 1] || '' : '';
  const dateRow = t.find((r) => r[0] === '日期');
  const docDate = dateRow ? dateRow[1] || '' : '';

  // 明细行：款项内容 | 款项类别 | 金额 | 附件张数 | 备注
  const items = [];
  if (head) {
    const i0 = t.indexOf(head);
    for (let i = i0 + 1; i < t.length; i++) {
      const r = t[i];
      if (!r || r[0] === '转账金额' || /^以上款项/.test(r[0] || '')) break;
      const cents = r.map(num).find((x) => x !== null);
      if (cents == null) continue;
      items.push({
        content: r[0] || '', kind: r[1] || '', amount: num(r[2]) != null ? num(r[2]) : cents, raw: r,
      });
    }
  }
  // 转账金额（小写）
  const totalRow = t.find((r) => r.includes('小写'));
  const total = totalRow ? num(totalRow[totalRow.indexOf('小写') + 1]) : null;

  // 记账月份：「贷记我单位 9 月份内部银行存款账户」
  const noteRow = t.find((r) => /贷记我单位/.test(r[0] || ''));
  const monthNo = noteRow ? Number((noteRow[0].match(/(\d{1,2})\s*月份/) || [])[1] || 0) || null : null;
  const yearNo = docDate ? Number(docDate.slice(0, 4)) : Number(String(createTime).slice(0, 4));

  // 单据状态（作废单不能当「已发起」依据）
  let status = '';
  for (const tb of tables) {
    const r = tb.find((x) => x[0] === '文档状态');
    if (r) { status = r[1] || ''; break; }
  }

  return {
    docNo,
    title: String(title || '').slice(0, 80),
    createTime,
    docDate,
    payUnit: payUnit.trim(),
    signUnit: signUnit.trim(),
    month: monthNo,
    year: yearNo,
    status,
    voided: /作废|撤销|废弃/.test(status),
    amount: total != null ? total : (items.reduce((s, x) => s + (x.amount || 0), 0) || null),
    items,
    contents: items.map((x) => x.content).join(' / '),
    kinds: [...new Set(items.map((x) => x.kind).filter(Boolean))].join(','),
  };
}

/**
 * 增量抓取已发起台账
 * @param {{done?:string, doneData?:object, out?:string, since?:string, force?:boolean, prev?:object, cookie?:string, get?:Function, log?:Function}} opt
 */
async function fetchIssued(opt = {}) {
  const log = opt.log || (() => {});
  const done = opt.doneData || JSON.parse(fs.readFileSync(opt.done || DEFAULT_DONE, 'utf-8'));
  const since = opt.since || '2026-06-01';
  const outFile = opt.out || DEFAULT_OUT;
  const targets = (done.rows || [])
    .filter((r) => /^ZZTZD/.test(r.docNo) && (r.createTime || '') >= since)
    .sort((a, b) => (a.createTime || '').localeCompare(b.createTime || ''));

  let prev = { items: [] };
  if (opt.prev) prev = opt.prev;
  else if (!opt.force && fs.existsSync(outFile)) {
    try { prev = JSON.parse(fs.readFileSync(outFile, 'utf-8')); } catch (e) { prev = { items: [] }; }
  }
  const have = new Map((prev.items || []).map((x) => [x.docNo, x]));
  const missing = targets.filter((r) => !have.has(r.docNo));

  const getImpl = opt.get || oaGet;
  const cookie = opt.cookie || (missing.length ? await getOaCookie() : '');
  const items = [];
  let fetched = 0, rej = 0;
  for (const r of targets) {
    if (have.has(r.docNo)) { items.push(have.get(r.docNo)); continue; }
    let html;
    try {
      html = (await getImpl(`/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${r.fdId}`, cookie)).body;
    } catch (e) { rej++; continue; }
    const p = parseTransfer(html, r.docNo, r.createTime, r.title);
    if (!p) { rej++; continue; }
    fetched++;
    items.push(p);
    log(`抓取中 ${fetched} 张…`);
  }
  const out = {
    generatedAt: new Date().toLocaleString('sv-SE'),
    since,
    count: items.length,
    items,
  };
  return { out, fetched, rej, targetCount: targets.length };
}

async function run(opt = {}) {
  const log = opt.log || (() => {});
  const outFile = opt.out || DEFAULT_OUT;
  const r = await fetchIssued({ ...opt, out: outFile });
  store.atomicWrite(outFile, JSON.stringify(r.out, null, 1));
  log(`已发起转账台账：${r.out.count} 张（本次新抓 ${r.fetched} 张，失败 ${r.rej} 张）`);
  if (r.rej) log(`⚠️ ${r.rej} 张未解析（详情页结构异常或超时），重跑会自动补抓`);
  return r;
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { since: val('since'), force: args.includes('--all'), out: val('out'), done: val('done') };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  run({ ...a, log: (m) => console.log(m) })
    .then((r) => {
      console.log('按月份分布：', JSON.stringify(r.out.items.reduce((acc, x) => { const k = x.month ? `${x.year}-${String(x.month).padStart(2, '0')}` : '?'; acc[k] = (acc[k] || 0) + 1; return acc; }, {})));
    })
    .catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { clean, num, tablesOf, parseTransfer, fetchIssued, run, parseArgs, DEFAULT_OUT, DEFAULT_DONE };
