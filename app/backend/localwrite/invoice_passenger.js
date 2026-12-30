'use strict';
/**
 * 票面乘车人回填的 Node 侧包装（2026-12-10）
 *
 * 真正干活的是 tools/face_passenger.py —— 铁路电子客票 PDF 的文本层只能靠 PyMuPDF 取
 * （Identity-H 字体 + 残缺 ToUnicode，纯 Node 解不出中文，实测 CMap 只有 1 个映射）；
 * 本文件只负责：挑 python、传参、收 stdout 的 JSON、超时与失败兜底。
 *
 * 定位：收尾链（post_sync）的一步，后台跑，失败只留痕、绝不阻断同步结论。
 * 幂等：python 侧只填空 passenger，重复跑只是把已完成的行跳过。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cfg, now, logOperation } = require('./_core');

const VERSION = 'invoice-passenger-v1';
const DEFAULT_LIMIT = 30;
const TIMEOUT_MS = 300000;                 // 30 张 × 下载 + 解析，够用；超时只算这一步失败

/** python 解释器候选：env 覆盖 → 本机托管环境 → PATH 上的 python */
function pyCandidates() {
  return require('../lib/selfpaths').pythonCandidates(process.env.WB3_PYTHON);
}

function pickPython() {
  for (const c of pyCandidates()) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; continue; }
    const r = spawnSync(c, ['-c', 'import fitz'], { encoding: 'utf8', timeout: 20000 });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

/**
 * 跑一轮票面乘车人提取
 * @param {object} opt {limit?, invNos?, operator?}
 * @returns {{version, skipped?, note?, candidates?, done?, noText?, image?, failed?}}
 */
function run(opt = {}) {
  const out = { version: VERSION };
  const rt = require('../gateway/runtime');
  if (rt.inTestRunner && rt.inTestRunner()) { out.skipped = 'test'; out.note = '测试进程不跑票面提取（需 PyMuPDF + 外部下载）'; return out; }

  const script = path.join(cfg().root, 'tools', 'face_passenger.py');
  if (!fs.existsSync(script)) { out.skipped = 'no-script'; out.note = `找不到 ${path.relative(cfg().root, script)}`; return out; }

  const py = pickPython();
  if (!py) { out.skipped = 'no-python'; out.note = '没找到带 PyMuPDF(fitz) 的 python；设 WB3_PYTHON 指向解释器，或跳过乘车人回填'; return out; }

  const c = cfg();
  const args = [script, '--apply', '--limit', String(Math.max(1, Number(opt.limit) || DEFAULT_LIMIT)),
    '--db', path.resolve(c.root, '..', 'data', 'live.db')];
  if (opt.invNos && opt.invNos.length) args.push('--no', opt.invNos.map(String).join(','));

  const t0 = Date.now();
  const r = spawnSync(py, args, {
    cwd: cfg().root, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  out.ms = Date.now() - t0;

  if (r.error) { out.skipped = 'spawn-failed'; out.note = `python 起不来：${r.error.message}`; return out; }
  const stdout = String(r.stdout || '');
  let j = null;
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { j = JSON.parse(t); break; } catch (e) { /* 不是 JSON 行，继续往前找 */ }
  }
  if (!j) {
    out.skipped = 'bad-output';
    out.note = `python 输出无法解析（退出码 ${r.status}）：${(String(r.stderr || '') || stdout).slice(-300)}`;
    return out;
  }
  if (j.error) { out.skipped = 'py-error'; out.note = j.error; return out; }

  out.candidates = j.candidates;
  out.done = j.done;
  out.noText = j.no_text;
  out.image = j.image;
  out.failed = j.failed;
  out.noDownload = j.no_download;
  out.note = `候选 ${j.candidates} 张：提取成功 ${j.done}，无文本层 ${j.no_text}，图片票 ${j.image}，失败 ${j.failed}`;
  if (j.items && j.items.length) out.items = j.items.slice(0, 10);
  out.version = j.version || VERSION;

  if (j.done) {
    try {
      const dbm = require('../repo/db');
      const db = dbm.open(c, { write: true });
      try {
        logOperation(db, {
          operationType: 'invoice_face_passenger', objectType: 'v3_invoice_ext', objectId: 'batch',
          after: { done: j.done, no_text: j.no_text, image: j.image, failed: j.failed, operator: opt.operator || 'sync-bg' },
          operator: opt.operator || 'sync-bg',
        });
      } finally { try { db.close(); } catch (e) { /* ignore */ } }
    } catch (e) { /* 审计失败不影响结果 */ }
  }
  return out;
}

/** 补库所有缺乘车人的票（干跑只统计，不发请求） */
function fillMissing(opt = {}) {
  return run({ ...opt, limit: Number(opt.limit) || 200 });
}

module.exports = { run, fillMissing, pickPython, VERSION };
