'use strict';
/**
 * 3.0 原生：OA 已办结流程清单抓取（只读）
 *
 * 原实现：legacy/v1_workbench/oa_fetch.js（2026-12-17 原生化，解析口径与输出字段逐项保持一致）
 * 接口：/km/review/km_review_main/kmReviewMain.do?method=list&myflow=done&pageno=N&rowsize=100
 *       在 OA 页面上下文 fetch（带登录 cookie），一页一批并发 4 个，结果按页码顺序拼，遇到第一个不满 100 条的页停止。
 * 输出：app/data/oa/oa_done.json
 *       { fetchedAt, scanned, total, byProject, byCategory, rows:[{fdId,title,docNo,person,createTime,endTime,status,node,project,category}] }
 *
 * 用法：node backend/fetchers/oa/done.js [--out=…] [--conc=4] [--no-enrich]
 */
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { openOaPage } = require('./client');

const APP = path.resolve(__dirname, '..', '..', '..');
const OA_DATA = path.join(APP, 'data', 'oa');
const DEFAULT_OUT = path.join(OA_DATA, 'oa_done.json');
const BOOKS_FILE = path.join(APP, 'config', 'books.json');
const LIST = '/km/review/km_review_main/kmReviewMain.do?method=list&myflow=done&pageno=';
const ROWSIZE = 100;
const MAX_PAGES = 40;
const REQUIRED_COLUMNS = 8; // 解析到文档状态列

function loadBooks(file = BOOKS_FILE) {
  const j = JSON.parse(fs.readFileSync(file, 'utf-8'));
  return (j.books || []).filter((b) => !b.archived);
}

function stripTags(s) {
  return String(s).replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

function classify(title, books) {
  let project = '其他';
  for (const b of books || []) {
    const kws = b.keywords || [b.label];
    if (kws.some((k) => title.includes(k))) { project = b.key; break; }
  }
  let category = '其他';
  if (/报销/.test(title)) category = '报销';
  else if (/合同结算|ERP-/.test(title)) category = '合同结算';
  return { project, category };
}

function parseRows(html, books, strict = false) {
  const rows = [];
  // 每个数据行以 <tr + kmss_href="...fdId=xxx" 开头
  const re = /<tr\s+kmss_href="([^"]*fdId=([0-9a-f]{32}))"[\s\S]*?<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const block = m[0], fdId = m[2];
    const tds = [...block.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => stripTags(x[1]));
    // tds[0]=checkbox, [1]=序号, [2]=主题, [3]=单据编号, [4]=发起人, [5]=创建时间, [6]=结束时间, [7]=文档状态, [8]=当前环节, [9]=当前处理人
    const title = tds[2] || '';
    if (!title || (strict && tds.length < REQUIRED_COLUMNS)) continue;
    const { project, category } = classify(title, books);
    rows.push({
      fdId, title,
      docNo: tds[3] || '',
      person: tds[4] || '',
      createTime: tds[5] || '',
      endTime: tds[6] || '',
      status: tds[7] || '',
      node: tds[8] || '',
      project, category,
    });
  }
  return rows;
}

/** 只认独立空表或仅含该表的页面，错误页里的布局空表不能作为翻页结束信号。 */
function isEmptyList(html) {
  if (/\bkmss_href\b/i.test(html)) return false;
  const page = html.trim().replace(/^(?:<!doctype\s+html>\s*)?<html\b[^>]*>\s*(?:<head\b[^>]*>\s*<\/head>\s*)?<body\b[^>]*>([\s\S]*)<\/body>\s*<\/html>$/i, '$1');
  const table = /^<table\b[^>]*>\s*(?:<thead\b[^>]*>([\s\S]*?)<\/thead>\s*)?(?:<tbody\b[^>]*>\s*<\/tbody>\s*)?<\/table>$/i.exec(page.trim());
  if (!table) return false;
  const header = (table[1] || '').trim();
  if (!header) return true;
  return !/<table\b/i.test(header) && (header.match(/<t[hd]\b/gi) || []).length >= REQUIRED_COLUMNS;
}

function parsePage(reply, p, books) {
  const html = reply?.result?.value;
  const ctx = `已办第${p}页`;
  if (reply?.exceptionDetails || typeof html !== 'string' || !html.trim()) {
    throw new store.ExtError('PARSE_FAILED', `OA${ctx}：请求失败或无响应内容`);
  }
  try {
    store.assertOaList(html, ctx);
  } catch (e) {
    // 满页后的空表可以结束翻页。登录页、异常响应和未识别的数据行不能按空表处理。
    if (p > 1 && e.code === 'PARSE_FAILED' && isEmptyList(html)) return [];
    throw e;
  }
  // 即使链接丢了 fdId，它仍然是一条待解析的数据行。
  const marked = (html.match(/<tr\b[^>]*\bkmss_href\b/gi) || []).length;
  const rows = parseRows(html, books, true);
  if (!rows.length || rows.length !== marked) {
    throw new store.ExtError('PARSE_FAILED', `OA${ctx}：发现 ${marked} 个单据行标记，仅解析出 ${rows.length} 条`);
  }
  return rows;
}

/** 只留已办结：有结束时间且状态为结束/归档 */
function isDoneRow(x) { return !!(x.endTime && /结束|归档/.test(x.status || '')); }

function dedupeSort(rows) {
  const seen = new Set();
  const uniq = rows.filter((x) => (seen.has(x.fdId) ? false : (seen.add(x.fdId), true)));
  uniq.sort((a, b) => (b.endTime || '').localeCompare(a.endTime || ''));
  return uniq;
}

/**
 * 抓取已办列表（不写文件）
 * @param {{page?:object, books?:Array, conc?:number, maxPages?:number, log?:Function}} opt
 * @returns {Promise<object>} oa_done.json 结构 + _req（请求页数）
 */
async function fetchDone(opt = {}) {
  const log = opt.log || (() => {});
  const books = opt.books || loadBooks();
  const own = !opt.page;
  const page = opt.page || await openOaPage();
  try {
    const C = Math.max(1, Number(opt.conc || process.env.OA_FETCH_CONC || 4));
    const maxPages = opt.maxPages || MAX_PAGES;
    const all = [];
    const seen = new Set();
    const fetchPage = p => page.evaluate(
      `fetch(${JSON.stringify(LIST + p + '&rowsize=' + ROWSIZE)},{credentials:"include"}).then(r=>{if(!r.ok) throw new Error('HTTP '+r.status); return r.text()})`,
    );
    let stop = false;
    let req = 0;
    for (let base = 1; base <= maxPages && !stop; base += C) {
      const pages = [];
      for (let p = base; p < base + C && p <= maxPages; p++) pages.push(p);
      const got = await Promise.all(pages.map(fetchPage));
      req += pages.length;
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        const rows = parsePage(got[i], p, books);
        if (rows.length && rows.every(r => seen.has(r.fdId))) {
          throw new store.ExtError('PARSE_FAILED', `OA已办第${p}页：整页重复，拒绝覆盖`);
        }
        for (const row of rows) seen.add(row.fdId);
        all.push(...rows);
        log(`page ${p}: +${rows.length}（累计 ${all.length}）`);
        if (rows.length < ROWSIZE) {
          // 末页之后的并发请求可能越界，仅检查是否仍有未见过的单据。
          const more = got.slice(i + 1).some(r => parseRows(r?.result?.value || '', books).some(row => !seen.has(row.fdId)));
          if (more) throw new store.ExtError('PARSE_FAILED', `OA已办第${p}页：不足一页但后续仍有新记录，拒绝覆盖`);
          stop = true; break;
        }
      }
    }
    // 显式限页仍按调用方要求截取。默认扫描达到上限时，需区分恰好满页与清单被截断。
    if (!stop && !opt.maxPages) {
      const next = maxPages + 1;
      const extra = parsePage(await fetchPage(next), next, books);
      req++;
      if (extra.length) throw new store.ExtError('PARSE_FAILED', `OA已办第${next}页仍有记录，超出 ${maxPages} 页上限，拒绝覆盖`);
    }
    const uniq = dedupeSort(all.filter(isDoneRow));
    // 已办结为 0 时几乎一定是会话/页面异常，不覆盖旧快照
    if (!uniq.length) throw new store.ExtError('EMPTY_UNEXPECTED', `扫描 ${all.length} 条但已办结为 0，拒绝覆盖`);
    const byProject = {}, byCat = {};
    for (const x of uniq) {
      byProject[x.project] = (byProject[x.project] || 0) + 1;
      byCat[x.category] = (byCat[x.category] || 0) + 1;
    }
    return {
      fetchedAt: store.nowLocal(),
      scanned: all.length, total: uniq.length,
      byProject, byCategory: byCat, rows: uniq, _req: req,
    };
  } finally { if (own) page.close(); }
}

/** 抓取 + 守卫写 + 运行日志 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const out = opt.out || DEFAULT_OUT;
  const t0 = Date.now();
  try {
    const books = opt.books || loadBooks();
    const own = !opt.page;
    const page = opt.page || await openOaPage();
    let r;
    try {
      r = await fetchDone({ ...opt, page, books, log });
    } finally { if (own) page.close(); }
    const req = r._req; delete r._req;
    const w = store.writeJsonGuarded(out, r, { label: 'oa_done.json', force: !!opt.force });
    store.logRun({ task: 'oa_done', status: 'ok', req, rows: r.total, ms: Date.now() - t0, msg: `backup=${w.backup || '-'}` });
    log(`已办扫描 ${r.scanned} 条 → 已办结 ${r.total} 条`);
    log('按项目: ' + JSON.stringify(r.byProject));
    log('按类别: ' + JSON.stringify(r.byCategory));
    return r;
  } catch (e) {
    const code = e instanceof store.ExtError ? e.code : '';
    store.logRun({ task: 'oa_done', status: 'fail', code, msg: String(e.message || e).slice(0, 500) });
    throw e;
  }
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { out: val('out'), conc: val('conc') ? Number(val('conc')) : null, noEnrich: args.includes('--no-enrich') };
}

if (require.main === module) {
  (async () => {
    const a = parseArgs(process.argv.slice(2));
    const out = a.out || DEFAULT_OUT;
    await run({ ...a, out, log: (m) => console.log(m) });
    if (a.noEnrich) return;
    // 与原脚本一致：列表刷新后补全转账通知单的填制/往来单位，再解析缺金额单据的表单结构
    try {
      console.log('补全转账通知单填制单位…');
      await require('./units').run({ done: out, log: (m) => console.log(m) });
    } catch (e) {
      console.warn('⚠️ 补全转账通知单填制单位失败:', e.message);
    }
    try {
      console.log('解析表单结构补金额…');
      await require('./form').run({ done: out, limit: 40, log: (m) => console.log(m) });
    } catch (e) {
      console.warn('⚠️ 表单解析失败（不影响列表刷新）:', e.message);
    }
  })().catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { loadBooks, stripTags, classify, parseRows, isDoneRow, dedupeSort, fetchDone, run, parseArgs, DEFAULT_OUT, LIST, ROWSIZE, MAX_PAGES };
