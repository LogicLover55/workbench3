'use strict';
/**
 * 3.0 原生：抓「已发起的备用金补足表」（BYJBZ）及明细 → 已发起台账（只读）
 *
 * 原实现：legacy/v2_workbench2/tools/fetch_reserve_issued.js（2026-12-17 原生化，输出结构与字段逐项保持一致）
 * 解析口径（2026-11-09 实测 3 张历史表）：
 *   - 明细行字段：序号 / 日期 / 单据名称 / 经办人 / 摘要 / 付款日期 / 金额 / 业务类别 / 备注 / 关联文档
 *   - 关联文档是隐藏 input：extendDataFormInfo.value(fd_3c61a2628ccf5c.<行号>.fd_3c3f3a54a72366)
 *     值是 JSON 数组（HTML 转义），docId 即 OA 的 fdId，可与 oa_document.fd_id 直接对上
 * 输出：<snapshot>/reserve_issued.json { generatedAt, formCount, itemCount, issuedCount, forms, issuedDocs }
 *
 * 用法：node backend/fetchers/oa/reserve_issued.js [--all] [--done=<oa_done.json>] [--out=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const { getOaCookie, oaGet } = require('./client');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_OUT = path.join(OA_DATA, 'reserve_issued.json');
/** 已办清单：3.0 原生数据目录 app/data/oa/oa_done.json */
function defaultDone() { return path.join(OA_DATA, 'oa_done.json'); }

const dec = (s) => String(s == null ? '' : s)
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const clean = (s) => String(s == null ? '' : s)
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();
const num = (s) => {
  const t = String(s == null ? '' : s).replace(/[,，\s元]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** 明细行里「序号/日期/单据名称/经办人/摘要/付款日期/金额/业务类别/备注」的文本格子 */
function parseTableRows(html) {
  const out = [];
  const tre = /<table[\s\S]*?<\/table>/gi;
  let m;
  while ((m = tre.exec(html))) {
    if (!/业务类别/.test(m[0])) continue;
    const rre = /<tr[\s\S]*?<\/tr>/gi;
    let r;
    while ((r = rre.exec(m[0]))) {
      const cells = [];
      const cre = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let c;
      while ((c = cre.exec(r[0]))) cells.push(clean(c[1]));
      // 数据行：序号(1..n) + 日期 YYYY-MM-DD 开头，共 9 列
      if (cells.length >= 8 && /^\d{1,3}$/.test(cells[0] || '') && /^\d{4}-\d{2}-\d{2}$/.test(cells[1] || '')) out.push(cells);
    }
  }
  return out;
}

/** 明细行的关联文档（隐藏 input 里的 JSON） */
function parseRelevance(html) {
  const map = new Map();
  const re = /extendDataFormInfo\.value\(fd_3c61a2628ccf5c\.(\d+)\.fd_3c3f3a54a72366\)"\s+value="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) {
    const i = Number(m[1]);
    let arr = [];
    try { arr = JSON.parse(dec(m[2])) || []; } catch (e) { arr = []; }
    map.set(i, (arr[0] || null));
  }
  return map;
}

function parseForm(html) {
  const rows = parseTableRows(html);
  const rel = parseRelevance(html);
  const items = rows.map((cells) => {
    const seq = Number(cells[0]);
    const d = rel.get(seq - 1) || null;
    return {
      seq,
      date: cells[1] || '',
      person: cells[3] || '',
      summary: cells[4] || '',
      payDate: cells[5] || '',
      amount: num(cells[6]),
      kind: cells[7] || '',
      note: cells[8] || '',
      docId: d ? d.docId : null,
      subject: d ? d.subject : null,
    };
  }).filter((x) => x.docId || x.amount != null);

  const txt = clean(html);
  // 备用金支出期间：表格里是独立的两个日期格
  const per = txt.match(/(\d{4}-\d{2}-\d{2})\s+(\d{4}-\d{2}-\d{2})\s+收款人姓名/);
  const total = items.reduce((s, x) => s + (x.amount || 0), 0);
  const statusRow = txt.match(/文档状态\s*([^\s]{2,10})/);
  return {
    items,
    total,
    periodFrom: per ? per[1] : '',
    periodTo: per ? per[2] : '',
    status: statusRow ? statusRow[1] : '',
  };
}

/** forms → 已发起单据 Map（同一 docId 取 createTime 最新的那张表） */
function buildIssued(forms) {
  const issued = new Map();
  for (const f of forms) {
    for (const it of f.items || []) {
      if (!it.docId) continue;
      const old = issued.get(it.docId);
      if (!old || String(f.createTime) > String(old.formTime)) {
        issued.set(it.docId, { docId: it.docId, subject: it.subject, formNo: f.docNo, formTime: f.createTime, amount: it.amount });
      }
    }
  }
  return issued;
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 抓取备用金已发起台账（不写文件）
 * @param {{done?:string, out?:string, force?:boolean, prev?:object, log?:Function, cookie?:string, get?:Function}} opt
 */
async function fetchReserveIssued(opt = {}) {
  const log = opt.log || (() => {});
  const getImpl = opt.get || oaGet;
  const doneFile = opt.done || defaultDone();
  const outFile = opt.out || DEFAULT_OUT;
  const done = JSON.parse(fs.readFileSync(doneFile, 'utf8'));
  const targets = (done.rows || [])
    .filter((r) => /^BYJBZ/i.test(r.docNo || ''))
    .sort((a, b) => String(a.createTime).localeCompare(String(b.createTime)));

  let prev = { forms: [] };
  if (opt.prev) prev = opt.prev;
  else if (!opt.force && fs.existsSync(outFile)) {
    try { prev = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch (e) { prev = { forms: [] }; }
  }
  const have = new Map((prev.forms || []).map((x) => [x.docNo, x]));

  const cookie = opt.cookie || await getOaCookie();
  const forms = [];
  let fetched = 0, failed = 0;
  for (const r of targets) {
    if (have.has(r.docNo)) { forms.push(have.get(r.docNo)); continue; }
    let html;
    try {
      html = (await getImpl(`/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${r.fdId}`, cookie)).body;
    } catch (e) { failed++; continue; }
    if (!/fd_3c61a2628ccf5c/.test(html)) { failed++; continue; }
    const p = parseForm(html);
    fetched++;
    forms.push({
      docNo: r.docNo, fdId: r.fdId, createTime: r.createTime, title: r.title,
      ...p,
      itemCount: p.items.length,
      linkedCount: p.items.filter((x) => x.docId).length,
    });
    log(`抓取中 ${fetched} 张…`);
  }

  const issued = buildIssued(forms);
  const out = {
    generatedAt: new Date().toLocaleString('sv-SE'),
    formCount: forms.length,
    itemCount: forms.reduce((s, f) => s + f.items.length, 0),
    issuedCount: issued.size,
    forms,
    issuedDocs: [...issued.values()],
  };
  return { out, fetched, failed, targetCount: targets.length };
}

/** 抓取并原子写入输出文件 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const outFile = opt.out || DEFAULT_OUT;
  const r = await fetchReserveIssued({ ...opt, out: outFile });
  writeJsonAtomic(outFile, r.out);
  log(`历史补足表 ${r.out.formCount} 张（本次新抓 ${r.fetched}，失败 ${r.failed}），明细 ${r.out.itemCount} 行，去重单据 ${r.out.issuedCount} 张`);
  if (r.failed) log(`⚠️ ${r.failed} 张未解析，重跑会自动补抓`);
  return r;
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { done: val('done'), out: val('out'), force: args.includes('--all') };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  run({ ...a, log: (m) => console.log(m) })
    .then((r) => {
      for (const f of r.out.forms) console.log(`  ${f.docNo}  ${String(f.createTime).slice(0, 10)}  ${String(f.items.length).padStart(2)} 行  合计 ${(f.total || 0).toFixed(2)}  关联 ${f.linkedCount}  ${f.status}`);
    })
    .catch((e) => { console.error('抓取备用金已发起失败：', e.message); process.exit(1); });
}

module.exports = { parseTableRows, parseRelevance, parseForm, buildIssued, fetchReserveIssued, run, parseArgs, defaultDone, DEFAULT_OUT };
