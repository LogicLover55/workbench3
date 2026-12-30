'use strict';
/**
 * 3.0 原生：待发起转账通知单候选生成（IO 编排层）
 *
 * 原实现：legacy/v2_workbench2/tools/build_transfer_candidates.js（2026-12-17 Phase 3 原生化）
 * 纯规则在 backend/domain/transferCandidates.js；本文件只负责读缓存、缺数据时补抓（--fetch）、写产物。
 * 数据落点：app/data/oa/
 *   oa_done.json、transfer_issued.json、transfer_overrides.json、oa_comm_att/、oa_payroll/、
 *   oa_doc_rows/、review_att/ → 输出 transfer_candidates.json（+ transfer_candidates_preview.md）
 *
 * 用法：node backend/fetchers/oa/build_candidates.js [--fetch] [--since=2026-09-01] [--skip=2026-07]
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const store = require('./store');
const selfpaths = require('../../lib/selfpaths');
const domain = require('../../domain/transferCandidates');
const docRows = require('./doc_rows');
const reviewAtt = require('./review_att');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULTS = {
  done: path.join(OA_DATA, 'oa_done.json'),
  issued: path.join(OA_DATA, 'transfer_issued.json'),
  overrides: path.join(OA_DATA, 'transfer_overrides.json'),
  rowsDir: path.join(OA_DATA, 'oa_doc_rows'),
  payrollDir: path.join(OA_DATA, 'oa_payroll'),
  commAttDir: path.join(OA_DATA, 'oa_comm_att'),
  reviewAttDir: path.join(OA_DATA, 'review_att'),
  out: path.join(OA_DATA, 'transfer_candidates.json'),
  md: path.join(OA_DATA, 'transfer_candidates_preview.md'),
};
const PY_DIR = path.join(__dirname, 'py');

function pythonExe() {
  for (const c of selfpaths.pythonCandidates(process.env.WB3_PYTHON || process.env.WB_PY)) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; } else return c;
  }
  return 'python';
}

function readJson(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { return dft; }
}

/** manifest 里的 f.file 形如 data\oa_comm_att\739\xxx.pdf → 原生目录下的绝对路径 */
function manifestFileAbs(commAttDir, file) {
  const rel = String(file || '').replace(/^data[\\/]+oa_comm_att[\\/]+/i, '');
  return path.join(commAttDir, rel);
}

/**
 * 生成候选（可注入各类 fetcher / 路径，便于单测）
 * @param {object} opt 见 DEFAULTS；另支持 fetch / since / skipPeriods / generatedAt / cookie / log /
 *                     docRowsFetcher / reviewAttFetcher / runPy（测试注入）
 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const P = {};
  for (const k of Object.keys(DEFAULTS)) P[k] = opt[k] || DEFAULTS[k];
  const fetch = !!opt.fetch;
  const since = opt.since || '2026-09-01';
  const skipPeriods = opt.skipPeriods || ['2026-07'];
  const problems = [];

  const done = opt.doneData || JSON.parse(fs.readFileSync(P.done, 'utf-8'));
  const issuedRaw = opt.issuedData || readJson(P.issued, { items: [] });
  const issued = Array.isArray(issuedRaw) ? issuedRaw : (issuedRaw.items || []);
  const overrides = opt.overridesData || readJson(P.overrides, {}) || {};
  const manifest = opt.manifestData || readJson(path.join(P.commAttDir, '_manifest.json'), []) || [];
  const rows = done.rows || [];

  // ---- 1. 需要表格的流程单（SBFL/FUEL/LEASE）：读缓存，缺且 --fetch 时补抓 ----
  const needRows = rows
    .filter((r) => (/^SBFL/.test(r.docNo) || /^CLRYJGSFTJB/.test(r.docNo) || /^CLZLFYHZ/.test(r.docNo))
      && (r.createTime || '') >= since && !domain.isWithdrawn(r.title))
    .map((r) => r.docNo);
  const rowsByDoc = {};
  const missingRows = [];
  for (const no of needRows) {
    const j = readJson(path.join(P.rowsDir, `${no}.json`), null);
    if (j) rowsByDoc[no] = j; else missingRows.push(no);
  }
  if (missingRows.length && fetch) {
    try {
      const fetcher = opt.docRowsFetcher || docRows.fetchDocRows;
      await fetcher({ docNos: missingRows, doneData: done, outDir: P.rowsDir, cookie: opt.cookie, log });
    } catch (e) { log(`⚠️ 补抓表格失败：${e.message}`); }
    for (const no of missingRows) {
      const j = readJson(path.join(P.rowsDir, `${no}.json`), null);
      if (j) rowsByDoc[no] = j;
    }
  }

  // ---- 2. 工资单 PDF：OCR 缓存（缺且 --fetch 时调用原生 python 脚本） ----
  fs.mkdirSync(P.payrollDir, { recursive: true });
  const payrollByFile = {};
  const py = opt.pythonExe || pythonExe();
  const runPy = opt.runPy || ((script, args, timeoutMs) => spawnSync(py, [script, ...args], { encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }));
  for (const doc of (Array.isArray(manifest) ? manifest : [])) {
    const pdfs = (doc.files || []).filter((f) => f.file && /\.pdf$/i.test(f.file) && /工资结算汇总单/.test(f.name || ''));
    for (const f of pdfs) {
      const cacheName = path.basename(f.file).replace(/\.pdf$/i, '.json');
      const cache = path.join(P.payrollDir, cacheName);
      if (!fs.existsSync(cache)) {
        if (!fetch) continue;
        try {
          const r = runPy(path.join(PY_DIR, 'ocr_payroll.py'), [manifestFileAbs(P.commAttDir, f.file), '--json'], 600000);
          if (r.status !== 0 || r.error) throw new Error(String((r.stderr || (r.error && r.error.message) || '').slice(-200)));
          store.atomicWrite(cache, String(r.stdout || '').trim());
        } catch (e) { problems.push(`工资单 OCR 失败 ${path.basename(f.file)}`); continue; }
      }
      const j = readJson(cache, null);
      if (j) payrollByFile[cacheName] = j;
    }
  }

  // ---- 3. 携程对公（XCCLRZBX）：附件 xls + python 解析 ----
  const xccDocs = rows
    .filter((r) => /^XCCLRZBX/.test(r.docNo) && (r.createTime || '') >= since && !domain.isWithdrawn(r.title));
  const xlsOf = (docNo) => {
    const dir = path.join(P.reviewAttDir, docNo);
    return fs.existsSync(dir) ? (fs.readdirSync(dir).find((n) => /\.xls$/i.test(n)) || null) : null;
  };
  const missingXcc = xccDocs.filter((d) => !xlsOf(d.docNo)).map((d) => d.docNo);
  if (missingXcc.length && fetch) {
    try {
      const fetcher = opt.reviewAttFetcher || reviewAtt.fetchReviewAtt;
      await fetcher({ docNos: missingXcc, doneData: done, outDir: P.reviewAttDir, cookie: opt.cookie, log });
    } catch (e) { log(`⚠️ 下载携程附件失败：${e.message}`); }
  }
  const xccByDoc = {};
  for (const d of xccDocs) {
    const xls = xlsOf(d.docNo);
    if (!xls) { xccByDoc[d.docNo] = { file: null }; continue; }
    try {
      const r = runPy(path.join(PY_DIR, 'parse_xcc_xls.py'), [path.join(P.reviewAttDir, d.docNo, xls), '--json'], 120000);
      if (r.status !== 0 || r.error) throw new Error('python exit ' + r.status);
      const j = JSON.parse(String(r.stdout || '').trim());
      xccByDoc[d.docNo] = { file: xls, rows: j.rows || [] };
    } catch (e) { xccByDoc[d.docNo] = { file: xls, error: true }; }
  }

  // ---- 4. 纯规则计算 + 写产物 ----
  const { out } = domain.computeCandidates({
    done, issued, overrides, rowsByDoc, payrollByFile, xccByDoc, manifest,
    since, skipPeriods, problems, generatedAt: opt.generatedAt,
  });
  store.atomicWrite(P.out, JSON.stringify(out, null, 1));
  try { store.atomicWrite(P.md, domain.renderPreviewMd(out)); } catch (e) { /* preview 失败不影响产物 */ }

  log(`候选 ${out.counts.items} 条：待发起 ${out.counts.pending}，已发起 ${out.counts.done}，待核对 ${out.counts.suspect}（跳过 ${out.counts.skipped} 条 ${skipPeriods.join('/')} 月）`);
  log(`已发起台账 ${out.counts.issuedPool} 张`);
  if (out.problems.length) log(`⚠️ ${out.problems.length} 项异常：${out.problems.join('；')}`);
  log(`→ ${P.out}`);
  return out;
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  const skip = val('skip');
  return {
    fetch: args.includes('--fetch'), since: val('since') || undefined,
    skipPeriods: skip ? skip.split(',').filter(Boolean) : undefined,
    out: val('out') || undefined, md: val('md') || undefined, done: val('done') || undefined,
    issued: val('issued') || undefined, overrides: val('overrides') || undefined,
    rowsDir: val('rows-dir') || undefined, payrollDir: val('payroll-dir') || undefined,
    commAttDir: val('comm-att-dir') || undefined, reviewAttDir: val('review-att-dir') || undefined,
  };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  run({ ...a, log: (m) => console.log(m) })
    .catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { DEFAULTS, PY_DIR, pythonExe, manifestFileAbs, run, parseArgs };
