'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 批量转账通知单服务
 *
 * 数据流：
 *   OA 已办/我参与 ── tools/fetch_* ──▶ data/transfer_candidates.json（候选）
 *   本服务：候选 → 用户勾选/改月份 → data.csv → 调 <本地路径> 暂存 OA 草稿
 *   批次与每条结果落库（transfer_batch / transfer_batch_item），草稿由用户在 OA 里审核提交
 *
 * 护栏（与月度结转同一套思路）：
 *   ① 只暂存不发送（fill.js 的边界），提交永远由人在 OA 里做
 *   ② 默认干跑：不带 apply 只生成 CSV 预览
 *   ③ 执行必须逐字输入确认文本（= 该批次金额合计）
 *   ④ 同一批次失败不自动重试；单条失败不影响其它条（fill.js 自身逐条容错）
 */
const fs = require('../support/fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('../support/deny').child_process;
const cfgMod = require('../support/config');

const { APP_ROOT, SNAPSHOT, OA_DATA, V21_TOOLS } = require('../support/paths');
const ZZZTD = '<本地路径>';
const CAND = path.join(OA_DATA, 'transfer_candidates.json');
const OVERRIDES = path.join(OA_DATA, 'transfer_overrides.json');
const MANUAL = path.join(SNAPSHOT, 'transfer_manual.json');   // 用户手工添加的候选行
const BATCH_DIR = path.join(SNAPSHOT, 'transfer_batch');

const { all, get, run } = require('../support/db');
const audit = require('../repositories/auditRepo');

const nowStr = () => new Date().toLocaleString('sv-SE');
const yuan = (c) => (c == null ? '' : (c / 100).toFixed(2));

function mkErr(code, message) { const e = new Error(message); e.code = code; throw e; }

/** 日志写失败不能拖垮服务（异步回调里的异常＝进程退出） */
function safeAudit(payload) {
  try { audit.logOperation(payload); } catch (e) { console.error('[transfer] 写操作日志失败：', e.message); }
}

const KIND_OF = { SBFL: '社保费', GZ: '工资', 'GZ-LABOR': '工资', FUEL: '车辆燃油', LEASE: '车辆租赁', XCC: '差旅', TRAVEL: '差旅', OTHER: '其他' };

/** 可从本模块发起的转账目标（= <本地路径> projects，枫林43MW 发 CSV 时替换成 枫林）。
 *  「电力竹溪」等电力板块项目不在其中——同名项目两家公司各有（竹溪=【示例建工】示例客户A竹溪 vs
 *  【电力】示例客户A竹溪），发错就是把电力项目的钱打到示例建工项目（2026-11-10 用户第 12 条）。
 *
 *  v2.1.40：改为按 books.json 的 inScope 取 label（原来写死四个 label，books.json 一加项目
 *  这里就漏，前端 transfer.html 还要再维护一份一模一样的白名单）。 */
function issueableLabels() {
  const s = new Set(['枫林']);   // 历史数据里的简写
  for (const k of cfgMod.booksInScope()) {
    const b = cfgMod.bookOf(k);
    if (b && b.label) s.add(String(b.label).trim());
  }
  return s;
}
const ISSUEABLE = { has: (v) => issueableLabels().has(String(v || '').trim()) };

function readManual() {
  if (!fs.existsSync(MANUAL)) return [];
  try { return JSON.parse(fs.readFileSync(MANUAL, 'utf8')); } catch (e) { return []; }
}

/** 手工添加一行候选（用于没被自动识别到的单据） */
function addManual(body) {
  const { sourceType, projectLabel, summary, month, amount, sourceDoc } = body || {};
  if (!KIND_OF[sourceType]) mkErr('BAD_REQUEST', `类型不对：${sourceType}`);
  const label = String(projectLabel || '').trim();
  if (!label) mkErr('BAD_REQUEST', '项目必填');
  const summ = String(summary || '').trim();
  if (!summ) mkErr('BAD_REQUEST', '摘要必填');
  const m = String(month == null ? '' : month).replace(/[^0-9]/g, '');
  if (!/^\d{1,2}$/.test(m) || Number(m) < 1 || Number(m) > 12) mkErr('BAD_MONTH', '月份必须是 1-12 数字');
  const amt = Number(amount);
  if (!(amt > 0)) mkErr('BAD_REQUEST', '金额必须大于 0');
  const list = readManual();
  const mm = String(Number(m)).padStart(2, '0');
  const kind = KIND_OF[body.kind] ? body.kind : KIND_OF[sourceType];   // 允许用户改款项类别
  const item = {
    id: `MANUAL|${sourceType}|${Date.now()}`,
    sourceType, sourceDoc: String(sourceDoc || '').trim() || '手工添加',
    sourceUnit: '', sourceCreate: nowStr(),
    period: `${new Date().getFullYear()}-${mm}`,
    project: null, projectLabel: label, projectRowName: '',
    kind,
    amountCents: Math.round(amt * 100), baseCents: Math.round(amt * 100), taxCents: 0,
    formula: '手工添加', summary: summ, depositMonth: Number(m), detail: {}, alreadyIssued: null,
  };
  list.push(item);
  fs.writeFileSync(MANUAL, JSON.stringify(list, null, 1), 'utf8');
  return { ok: true, item };
}

/** 删除手工行（只允许删 MANUAL| 开头的），顺带清掉它的 override */
function removeManual(id) {
  if (!/^MANUAL\|/.test(String(id || ''))) mkErr('BAD_REQUEST', '只能删除手工添加的行');
  fs.writeFileSync(MANUAL, JSON.stringify(readManual().filter((x) => x.id !== id), null, 1), 'utf8');
  if (fs.existsSync(OVERRIDES)) {
    try {
      const ov = JSON.parse(fs.readFileSync(OVERRIDES, 'utf8'));
      if (ov[id]) { delete ov[id]; fs.writeFileSync(OVERRIDES, JSON.stringify(ov, null, 1), 'utf8'); }
    } catch (e) { /* override 坏了不挡删除 */ }
  }
  return { ok: true, id };
}

/** 读候选（含每条的当前月份/摘要 = 基础值 + override 覆盖值） */
function candidates() {
  if (!fs.existsSync(CAND)) {
    return { empty: true, message: '候选清单还没生成，点「重新生成候选」（需 Chrome 已登录 OA）' };
  }
  let j;
  try { j = JSON.parse(fs.readFileSync(CAND, 'utf8')); } catch (e) { return { empty: true, message: '候选文件损坏，请重新生成' }; }
  let ov = {};
  if (fs.existsSync(OVERRIDES)) {
    try { ov = JSON.parse(fs.readFileSync(OVERRIDES, 'utf8')); } catch (e) { ov = {}; }
  }
  const items = (j.items || []).concat(readManual()).map((it) => {
    const o = ov[it.id] || {};
    return {
      ...it,
      month: o.month != null ? String(o.month) : String(it.depositMonth || ''),
      summary: o.summary || it.summary,
      status: o.status || (it.alreadyIssued && it.alreadyIssued.mode === 'exact' ? 'issued' : (it.alreadyIssued ? 'suspect' : 'pending')),
      issuedDocNo: (it.alreadyIssued && it.alreadyIssued.docNo) || (o.status === 'issued' ? (o.docNo || '人工确认') : null),
      suspectNote: it.alreadyIssued && it.alreadyIssued.mode === 'suspect' ? it.alreadyIssued.note : null,
      manual: Boolean(o.status === 'issued'),
      skipped: o.status === 'skip',
      voucherDraftId: draftIdOfCandidate(it.id),
    };
  });
  const pending = items.filter((x) => x.status === 'pending' && !x.skipped);
  return {
    empty: false,
    generatedAt: j.generatedAt,
    issuedCount: j.counts ? j.counts.issuedPool : null,
    counts: {
      total: items.length,
      pending: pending.length,
      issued: items.filter((x) => x.status === 'issued').length,
      suspect: items.filter((x) => x.status === 'suspect').length,
      skipped: items.filter((x) => x.skipped).length,
      pendingCents: pending.reduce((s, x) => s + x.amountCents, 0),
    },
    items,
  };
}

/**
 * 按候选 id 取一条（含 override 生效后的摘要/月份/状态）。
 *
 * 用途（v2.1.41，用户第 25 条）：候选列表里「已发起」的行从没走过暂存草稿流程
 * （它们是拿 OA 已发台账比对出来的），所以 transfer_batch_item 里没有对应行，
 * 生成凭证时不能只认批次明细 —— 这里让凭证服务直接按候选取数。
 */
function candidateById(id) {
  const c = candidates();
  if (c.empty) return null;
  return (c.items || []).find((x) => String(x.id) === String(id)) || null;
}

/** 批量版（候选文件只读一次） */
function candidatesByIds(ids) {
  const c = candidates();
  if (c.empty) return [];
  const want = new Set((ids || []).map(String));
  return (c.items || []).filter((x) => want.has(String(x.id)));
}

/**
 * 该候选已生成的转账凭证草稿 id（没有就 null）
 *
 * 两条来源：① 按候选直接生成的（草稿 meta 里存 candidateId）；② 曾在批次里暂存过的
 * （transfer_batch_item.voucher_draft_id）。已发起行在列表上就能直接「打开草稿」，
 * 不用点「生成凭证」再被 draft_exists 阻断一次。
 */
function draftIdOfCandidate(cid) {
  const hit = get(`SELECT id FROM voucher_draft
    WHERE source_type='transfer' AND IFNULL(status,'')<>'cancelled'
      AND instr(IFNULL(meta_json,''), ?) > 0
    ORDER BY id DESC LIMIT 1`, ['"candidateId":"' + String(cid) + '"']);
  if (hit) return Number(hit.id);
  const bi = get(`SELECT voucher_draft_id FROM transfer_batch_item
    WHERE candidate_id=? AND IFNULL(voucher_draft_id,0)>0 ORDER BY id DESC LIMIT 1`, [String(cid)]);
  return bi ? Number(bi.voucher_draft_id) : null;
}

/** 用户改动（月份/摘要/状态）→ 写 overrides → 重算候选 */
function saveOverride(body) {
  const { id } = body;
  if (!id) mkErr('BAD_REQUEST', '缺少候选 id');
  let ov = {};
  if (fs.existsSync(OVERRIDES)) {
    try { ov = JSON.parse(fs.readFileSync(OVERRIDES, 'utf8')); } catch (e) { ov = {}; }
  }
  const cur = ov[id] || {};
  if (body.month != null) cur.month = String(body.month).replace(/月/g, '');
  if (body.summary != null) cur.summary = String(body.summary).trim();
  if (body.status != null) cur.status = body.status;             // issued | pending | skip
  if (body.docNo != null) cur.docNo = body.docNo;
  if (body.note != null) cur.note = body.note;
  if (body.reset) delete ov[id]; else ov[id] = cur;
  fs.writeFileSync(OVERRIDES, JSON.stringify(ov, null, 1), 'utf8');
  return { ok: true, id, saved: cur };
}

/** 重新生成候选（异步跑 tools/build_transfer_candidates.js，Chrome 需已登录 OA） */
function refresh(apply) {
  const script = path.join(V21_TOOLS, 'build_transfer_candidates.js');
  const args = apply === true ? ['--fetch'] : [];
  if (apply !== true) {
    return { apply: false, hint: '预览说明：正式刷新会重新抓 OA（社保表/工资OCR/台账），约 5-10 分钟，需 Chrome 已登录 OA。' };
  }
  const child = execFile(process.execPath, [script, '--fetch'], { cwd: APP_ROOT, timeout: 900000 }, (err, stdout, stderr) => {
    safeAudit({
      operationType: err ? 'transfer_refresh_failed' : 'transfer_refresh',
      objectType: 'transfer_candidates', objectId: 'candidates',
      after: { ok: !err, output: String(err ? err.message + '\n' + stdout + stderr : stdout).slice(0, 2000), at: nowStr() },
      operator: 'api',
    });
  });
  return { apply: true, pid: child.pid, hint: '候选刷新已在后台启动（约 5-10 分钟），页面稍后点「刷新读取」看结果。' };
}

/** 生成 CSV（发起端 <本地路径> 的输入格式） */
function buildCsv(items, issueDate) {
  const head = '项目,金额,摘要,款项类别,月份,日期';
  // v2.1.32 用户需求：发起时间可在预览时指定（默认今天），落 CSV「日期」列 → OA 表单日期
  const today = validDate(issueDate) || new Date().toLocaleDateString('sv-SE');
  const lines = items.map((it) => {
    const amt = (it.amountCents / 100).toFixed(2);
    const escape = (s) => /[",\n]/.test(s) ? '"' + String(s).replace(/"/g, '""') + '"' : s;
    return [it.projectLabel.replace('枫林43MW', '枫林'), amt, escape(it.summary), it.kind === '社保费' ? '社保费' : (it.kind || '其他'), it.month, today].join(',');
  });
  return '\ufeff' + head + '\n' + lines.join('\n') + '\n';
}

/** 发起日期校验：空 → null（用今天）；非法直接报错，避免日期悄悄变成今天 */
function validDate(d) {
  const s = String(d || '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) {
    mkErr('BAD_REQUEST', `发起日期格式应为 YYYY-MM-DD：${s}`);
  }
  return s;
}

/** 创建批次（dry-run 只返回预览；apply 需确认文本 = 金额合计） */
function createBatch(body) {
  const { ids, confirm, apply, date } = body || {};
  // 发起日期先校验（dry-run 预演与 apply 都走它，非法直接报错不悄悄用今天）
  const issueDate = validDate(date);
  if (!Array.isArray(ids) || !ids.length) mkErr('BAD_REQUEST', '未勾选任何候选');
  const c = candidates();
  const picked = c.items.filter((x) => ids.includes(x.id));
  if (picked.length !== ids.length) mkErr('BAD_REQUEST', '有候选不存在或已过期，请刷新后重选');
  const bad = picked.filter((x) => x.status === 'issued');
  if (bad.length) mkErr('ALREADY_ISSUED', `勾选中含已发起的：${bad.map((x) => x.projectLabel + ' ' + x.summary).join('、')}`);
  const badM = picked.filter((x) => !/^\d{1,2}$/.test(String(x.month)));
  if (badM.length) mkErr('BAD_MONTH', `月份必须是 1-12 数字：${badM.map((x) => x.projectLabel).join('、')}`);
  // 电力板块项目硬拦截：宁可发起不了也不能发错项目
  const notIssue = picked.filter((x) => !ISSUEABLE.has(x.projectLabel.replace('枫林43MW', '枫林')));
  if (notIssue.length) {
    mkErr('NOT_ISSUEABLE', `以下候选不是示例建工转账目标（电力板块项目，请另行处理或等配置目标）：${notIssue.map((x) => `${x.projectLabel} ${x.summary} ${yuan(x.amountCents)}`).join('、')}`);
  }

  const totalCents = picked.reduce((s, x) => s + x.amountCents, 0);
  const csv = buildCsv(picked, issueDate);

  if (apply !== true) {
    return { apply: false, itemCount: picked.length, totalCents, totalText: yuan(totalCents), csv, items: picked.map((x) => ({ id: x.id, project: x.projectLabel, month: x.month, summary: x.summary, amount: yuan(x.amountCents) })) };
  }
  // 确认文本 = 该批次金额合计（逐字）
  if (String(confirm || '').trim() !== yuan(totalCents)) {
    mkErr('CONFIRM_MISMATCH', `确认文本不符：请输入本批次金额合计 ${yuan(totalCents)}`);
  }
  fs.mkdirSync(BATCH_DIR, { recursive: true });
  const stamp = new Date().toLocaleString('sv-SE').replace(/[-: ]/g, '').slice(0, 14);
  const csvPath = path.join(BATCH_DIR, `batch_${stamp}.csv`);
  fs.writeFileSync(csvPath, csv, 'utf8');

  const info = run(`INSERT INTO transfer_batch(status,csv_path,total_cents,item_count,confirm_text,started_at,issue_date) VALUES('pending',?,?,?,?,?,?)`,
    [csvPath, totalCents, picked.length, String(confirm).trim(), nowStr(), issueDate]);
  const batchId = Number(info.lastInsertRowid || info.changes && get('SELECT MAX(id) id FROM transfer_batch').id);
  for (const x of picked) {
    run(`INSERT INTO transfer_batch_item(batch_id,candidate_id,project,project_label,period,month,summary,kind,amount_cents,detail_json,status)
         VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`,
      [batchId, x.id, x.project, x.projectLabel, x.period, x.month, x.summary, x.kind, x.amountCents,
        // 0014：把候选明细（工资代扣/社保分项等）快照进批次，候选 JSON 每月重跑会覆盖，
        // 不存的话生成凭证时取不到代扣明细（工资只能退回全额 221101/100501）
        x.detail ? JSON.stringify(x.detail) : null]);
  }
  return { apply: true, batchId, itemCount: picked.length, totalCents, totalText: yuan(totalCents), csv, csvPath };
}

/** 执行批次：调 fill.js（只暂存 OA 草稿，不发送） */
function runBatch(batchId) {
  const b = get('SELECT * FROM transfer_batch WHERE id=?', [batchId]);
  if (!b) mkErr('NOT_FOUND', '批次不存在');
  if (b.status === 'running') mkErr('BUSY', '该批次正在执行');
  if (b.status === 'done') mkErr('DONE', '该批次已完成，如需重发请新建批次（避免重复暂存）');
  if (!fs.existsSync(path.join(ZZZTD, 'fill.js'))) mkErr('NO_TOOL', `找不到发起脚本 ${ZZZZTD_error()}`);
  run(`UPDATE transfer_batch SET status='running', started_at=? WHERE id=?`, [nowStr(), batchId]);
  run(`UPDATE transfer_batch_item SET status='pending', result_json=NULL, draft_no=NULL WHERE batch_id=?`, [batchId]);

  const child = execFile(process.execPath, [path.join(ZZZTD, 'fill.js'), b.csv_path], { cwd: ZZZTD, timeout: 1800000 }, (err, stdout, stderr) => {
    const out = String(stdout || '') + String(stderr || '');
    const items = all('SELECT * FROM transfer_batch_item WHERE batch_id=?', [batchId]);
    const keyOf = (it) => `${it.project_label === '枫林43MW' ? '枫林' : it.project_label}-${(it.amount_cents / 100).toFixed(2)}`;

    /**
     * v2.1.32：以 fill.js 的 results/结果_*.json 为权威（每条含 key/ok/fdId/verify）。
     * 旧实现解析 stdout 的「✔ key」行——但 fill.js 实际输出「✓ 已暂存 fdId=…」不含 key，
     * 格式从未对上过 → 批次显示「成功 0 失败 0」、条目全 pending，草稿其实已在 OA。
     * 匹配方式：在 1 小时内的结果文件里选「命中本批 key 最多」的那份。
     */
    let recs = null;
    try {
      const rdir = path.join(ZZZTD, 'results');
      let best = null, bestHits = -1;
      // v2.1.33：先按 mtime 新→旧排序再遍历，命中数同分时保留更新的文件
      //（旧实现按目录序遍历、同分保留先遇到=更旧的文件，重跑批次会把上一次失败的旧结果当权威）
      const files = fs.readdirSync(rdir)
        .filter((f) => /^结果_\d+\.json$/.test(f))
        .map((f) => path.join(rdir, f))
        .filter((fp) => { try { return Date.now() - fs.statSync(fp).mtimeMs <= 3600e3; } catch (e) { return false; } })
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const fp of files) {
        let arr; try { arr = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { continue; }
        if (!Array.isArray(arr)) continue;
        const hits = items.filter((it) => arr.some((r) => r && r.key === keyOf(it))).length;
        if (hits > bestHits) { bestHits = hits; best = arr; }
      }
      if (bestHits > 0) recs = best;
    } catch (e) { console.error('[transfer] 读结果文件失败，回退 stdout 解析：', e.message); }

    for (const it of items) {
      const key = keyOf(it);
      const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (recs) {
        const r = recs.find((x) => x && x.key === key);
        if (r && r.ok && r.fdId) {
          run(`UPDATE transfer_batch_item SET status='ok', draft_no=?, result_json=? WHERE id=?`,
            [r.fdId, JSON.stringify({ key, fdId: r.fdId, url: r.url, at: nowStr() }), it.id]);
        } else if (r) {
          const detail = Array.isArray(r.bad) ? r.bad.join(',') : (r.save && r.save.error) || 'fill.js 未成功暂存该条';
          run(`UPDATE transfer_batch_item SET status='failed', result_json=? WHERE id=?`,
            [JSON.stringify({ key, skipped: !!r.skipped, detail: String(detail).slice(0, 300), at: nowStr() }), it.id]);
        } else {
          run(`UPDATE transfer_batch_item SET status='failed', result_json=? WHERE id=?`,
            [JSON.stringify({ key, detail: '结果文件里没有该条（fill.js 中断或未执行到）', at: nowStr() }), it.id]);
        }
        continue;
      }
      // 兜底：结果文件没读到时按 stdout 的 ✓/✗/✔/✘ 行判断
      const okRe = new RegExp(`[✔✓].*${esc}`);
      const failRe = new RegExp(`[✘✗].*${esc}`);
      if (okRe.test(out)) {
        run(`UPDATE transfer_batch_item SET status='ok', result_json=? WHERE id=?`, [JSON.stringify({ key, at: nowStr() }), it.id]);
      } else if (failRe.test(out)) {
        const m = out.match(failRe);
        run(`UPDATE transfer_batch_item SET status='failed', result_json=? WHERE id=?`, [JSON.stringify({ key, detail: (m && m[0] || '').slice(0, 300) }), it.id]);
      }
    }
    const failed = get(`SELECT COUNT(*) n FROM transfer_batch_item WHERE batch_id=? AND status='failed'`, [batchId]).n;
    const okN = get(`SELECT COUNT(*) n FROM transfer_batch_item WHERE batch_id=? AND status='ok'`, [batchId]).n;
    run(`UPDATE transfer_batch SET status=?, message=?, finished_at=? WHERE id=?`,
      [failed && !okN ? 'failed' : 'done', `暂存完成：成功 ${okN}，失败 ${failed}（草稿在 OA 草稿箱，请人工审核后提交）`, nowStr(), batchId]);
  });
  return { ok: true, batchId, pid: child.pid, hint: 'fill.js 已在后台启动（逐条开 OA 页面填表，每条约 30-60 秒）。请保持 Chrome 开着 OA。页面会轮询进度。' };
}

function ZZZTD_error() { return `${ZZZTD}/fill.js（先双击「2.批量发起.bat」确认脚本可用）`; }

function batchDetail(batchId) {
  const b = get('SELECT * FROM transfer_batch WHERE id=?', [batchId]);
  if (!b) return null;
  const items = all('SELECT * FROM transfer_batch_item WHERE batch_id=? ORDER BY id', [batchId]);
  return { ...b, totalText: yuan(b.total_cents), items: items.map((x) => ({ ...x, amountText: yuan(x.amount_cents) })) };
}

function batches() {
  const rows = all('SELECT * FROM transfer_batch ORDER BY id DESC LIMIT 30');
  return { items: rows.map((b) => {
    const c = get('SELECT COUNT(*) n, SUM(CASE WHEN status=\'ok\' THEN 1 ELSE 0 END) ok, SUM(CASE WHEN status=\'failed\' THEN 1 ELSE 0 END) failed FROM transfer_batch_item WHERE batch_id=?', [b.id]);
    return { ...b, totalText: yuan(b.total_cents), okCount: c.ok || 0, failedCount: c.failed || 0 };
  }) };
}

/** 候选的原始单据数据（供「看原表/看PDF」核对弹窗） */
function sourceOf(id) {
  const c = candidates();
  const it = (c.items || []).find((x) => x.id === id);
  if (!it) mkErr('NOT_FOUND', '候选不存在');
  if (/^MANUAL\|/.test(it.id)) mkErr('BAD_REQUEST', '手工添加的行没有原始单据');
  if (it.sourceType === 'GZ' || it.sourceType === 'GZ-LABOR') {
    if (!it.sourceFile) mkErr('NOT_FOUND', '该行没有关联的工资单 PDF');
    const abs = path.join(OA_DATA, String(it.sourceFile).replace(/^data[\\/]/, ''));
    if (!fs.existsSync(abs)) mkErr('NOT_FOUND', '工资单 PDF 不在本地，请点「重新生成候选」补抓');
    return { type: 'pdf', url: '/' + String(it.sourceFile).replace(/\\/g, '/'), name: path.basename(abs) };
  }
  const j = path.join(OA_DATA, 'oa_doc_rows', `${it.sourceDoc}.json`);
  if (!fs.existsSync(j)) mkErr('NOT_FOUND', `原表未缓存（${it.sourceDoc}），点「重新生成候选」补抓`);
  let rows;
  try { rows = JSON.parse(fs.readFileSync(j, 'utf8')); } catch (e) { mkErr('NOT_FOUND', '原表缓存损坏，请重新生成候选'); }
  return { type: 'table', docNo: it.sourceDoc, tables: rows.tables || [] };
}

module.exports = { candidates, candidateById, candidatesByIds, draftIdOfCandidate, saveOverride, refresh, createBatch, runBatch, batchDetail, batches, addManual, removeManual, sourceOf };
