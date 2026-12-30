'use strict';
/**
 * 月结办理 · 写动作（2026-12-22）
 *   generateDrafts  生成/重生成 4 类手工结转草稿（本地库，不写 NCC；草稿只读，金额按余额快照定死）
 *   cancelDraft     作废未写入的月结草稿（仅 draft/exported）
 *   refreshBalance  重拉 NCC 当月余额并打 last_refresh_at（写本地）
 *   runTransfer     序号1/2/3：预检 → 执行 → 序号1 内遗留调平 → 重拉余额 → 成对校验 → 落 step（写 NCC/CDP）
 *   complete        终验全过才允许点完成月结：加期间锁（关闭后所有月结写动作被拒）
 *   unlock          解锁按钮：仅最近已月结期间可解锁，必填原因，写审计；解锁后须重验再锁
 *   writeGate       给 gateway/sources.js 的 nccInsert 用：月结草稿写入 NCC 前再查一次门禁
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const dbm = require('../repo/db');
const SP = require('../lib/selfpaths');
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const CP = require('../domain/rules/closingPlan');
const QF = require('../app/queries/closingFlow');
const W = require('./vouchers');
const VG = require('./voucher_generate');

const _busy = new Set();

function adapter(db) {
  return { all: (sql, params) => db.prepare(sql).all(...(Array.isArray(params) ? params : (params == null ? [] : [params]))) };
}
function readFlow(book, period) {
  const c = cfg();
  const db = dbm.open(c, { write: false });
  try {
    return QF.flowData({ repo: adapter(db), cfg: c, book, period });
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}
function parseBP(body) {
  const b = body || {};
  const period = String(b.period || '');
  if (!/^\d{4}-\d{2}$/.test(period)) throw err('PARAM_INVALID', '期间格式应为 YYYY-MM（如 2026-10）');
  const c = cfg();
  const book = b.book ? String(b.book) : require('../domain/rules/bookScope').defaultBook(c.books);
  const bookCfg = (c.books.books || []).find(x => x.key === book);
  if (!bookCfg || !bookCfg.inScope) throw err('PARAM_INVALID', `账簿 ${book} 不在范围内`);
  const bc = c.rules.closingSteps && c.rules.closingSteps.books && c.rules.closingSteps.books[book];
  return { book, period, bookCfg, bc };
}
function assertEnabled(bc, book) {
  if (!bc || !bc.enabled) throw err('FORBIDDEN', `月结办理暂未开放账簿「${book}」（先松岭跑通）`);
}
function lastDayOf(period) { return QF.lastDayOf(period); }

function insertDraft(db, d, draftNo, validation) {
  const ts = now();
  const res = db.prepare(`INSERT INTO voucher_draft
    (draft_no, book, fiscal_year, period, voucher_date, source_type, oa_id, oa_ids, status, template_version,
     template_json, summary, attachment, meta_json, total_debit_cents, total_credit_cents, lines_json, validation_json,
     confirmed_by, confirmed_at, ncc_pk_voucher, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    draftNo, d.book, d.fiscalYear, d.period, d.voucherDate, d.sourceType, null, null, 'draft', d.templateVersion,
    JSON.stringify(d.template || null), d.summary, 0, JSON.stringify(d.meta || {}),
    d.totalDebitCents, d.totalCreditCents, JSON.stringify(d.lines), JSON.stringify(validation),
    null, null, null, ts, ts,
  );
  return Number(res.lastInsertRowid);
}

function upsertPeriod(db, book, period, patch) {
  const c = cfg();
  const ts = now();
  const cur = db.prepare('SELECT * FROM v3_closing_period WHERE book=? AND period=?').get(book, period);
  if (!cur) {
    db.prepare(`INSERT INTO v3_closing_period
      (book, period, status, locked, plan_json, plan_at, plan_snapshot_json, last_refresh_at, completed_at, completed_by, unlocked_at, unlock_reason, note, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      book, period, patch.status || 'open', patch.locked == null ? 0 : patch.locked,
      patch.plan_json == null ? null : patch.plan_json, patch.plan_at == null ? null : patch.plan_at,
      patch.plan_snapshot_json == null ? null : patch.plan_snapshot_json, patch.last_refresh_at == null ? null : patch.last_refresh_at,
      patch.completed_at == null ? null : patch.completed_at, patch.completed_by == null ? null : patch.completed_by,
      patch.unlocked_at == null ? null : patch.unlocked_at, patch.unlock_reason == null ? null : patch.unlock_reason,
      patch.note == null ? null : patch.note, ts, ts);
    return;
  }
  const sets = []; const args = [];
  for (const k of ['status', 'locked', 'plan_json', 'plan_at', 'plan_snapshot_json', 'last_refresh_at', 'completed_at', 'completed_by', 'unlocked_at', 'unlock_reason', 'note']) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) { sets.push(`${k}=?`); args.push(patch[k] == null ? null : patch[k]); }
  }
  sets.push('updated_at=?'); args.push(ts, book, period);
  db.prepare(`UPDATE v3_closing_period SET ${sets.join(', ')} WHERE book=? AND period=?`).run(...args);
}

function upsertStep(db, book, period, key, s) {
  const ts = now();
  const cur = db.prepare('SELECT id FROM v3_closing_step WHERE book=? AND period=? AND step_key=?').get(book, period, key);
  const args = [s.status || 'todo', s.draft_id == null ? null : s.draft_id, s.voucher_no == null ? null : s.voucher_no,
    s.amount_cents == null ? null : s.amount_cents, s.note == null ? null : s.note,
    s.detail ? JSON.stringify(s.detail) : null, s.applied_by || 'web', s.applied_at || null, ts];
  if (cur) {
    db.prepare(`UPDATE v3_closing_step SET status=?, draft_id=?, voucher_no=?, amount_cents=?, note=?, detail_json=?, applied_by=?, applied_at=COALESCE(?, applied_at), updated_at=? WHERE id=?`).run(...args, cur.id);
  } else {
    db.prepare(`INSERT INTO v3_closing_step (status, draft_id, voucher_no, amount_cents, note, detail_json, applied_by, applied_at, updated_at, book, period, step_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(...args, book, period, key);
  }
}

/** 生成/重生成全部手工结转草稿（本地写；默认 dry-run，apply:true 才落库） */
function generateDrafts({ body }) {
  const b = body || {};
  const { book, period, bc } = parseBP(b);
  assertEnabled(bc, book);
  const c = cfg();
  if (b.apply !== true) {
    const db = dbm.open(c, { write: false });
    try {
      const f = QF.flowData({ repo: adapter(db), cfg: c, book, period });
      return { apply: false, plan: f.plan, steps: (f.steps || []).filter(s => s.kind === 'manual'), can: f.can, gates: f.gates };
    } finally { try { db.close(); } catch (e) { /* ignore */ } }
  }
  return withWriteTx((db) => {
    const f = QF.flowData({ repo: adapter(db), cfg: c, book, period });
    if (!f.enabled) throw err('FORBIDDEN', '月结办理暂未开放该账簿');
    if (f.periodState.locked) throw err('BLOCKED_BY_CHECK', '本月已月结并加锁；如需修改先解锁');
    if (!f.balance.rows) throw err('BLOCKED_BY_CHECK', '没有当期余额数据，先刷新 NCC 余额');
    if (f.today <= lastDayOf(period)) throw err('BLOCKED_BY_CHECK', `期间未结束（${lastDayOf(period)} 之后才能月结办理）`);
    if (f.prior.blockers.length) throw err('BLOCKED_BY_CHECK', `上期未结清或遗留未登记：${f.prior.blockers.join('；')}`, { blockers: f.prior.blockers });
    if (!f.balance.balanceFresh) throw err('BLOCKED_BY_CHECK', '最近一次写入后尚未重拉余额，先刷新余额');
    if (f.gaps.current.length) throw err('BLOCKED_BY_CHECK', `当期凭证缺号（${f.gaps.current.slice(0, 10).join('、')}），不允许月结`);
    if (f.gaps.unexplainedTransfers.length) throw err('BLOCKED_BY_CHECK', '当期已存在同名结转凭证，不能补写手工凭证');
    const anyEntered = (f.steps || []).some(s => s.kind === 'manual' && s.draft && s.draft.status === 'entered');
    if (anyEntered) throw err('BLOCKED_BY_CHECK', '已有手工结转凭证写入 NCC，不能重新生成草稿（如需修改先按回退流程处理）');

    const livePlan = CP.manualPlan({ cfg: c, book, rows: readRows(db, book, period), names: readNames(db, book), projectName: QF.projectNameOf(c, book) });
    if ((livePlan.blockers || []).length) throw err('BLOCKED_BY_CHECK', `当前余额下取数有阻断项：${livePlan.blockers.join('；')}`, { blockers: livePlan.blockers });
    const snapshot = { pulledAt: f.balance.pulledAt, asOf: f.balance.asOf, rowCount: f.balance.rows, capturedAt: now() };
    const storedPlan = { ...livePlan, snapshot };

    // 取消所有未写入的旧月结草稿（可重生成场景）
    db.prepare(`UPDATE voucher_draft SET status='cancelled', updated_at=? WHERE book=? AND period=? AND source_type LIKE 'closing_%' AND status IN ('draft','exported')`).run(now(), book, period);

    const out = [];
    for (const entry of livePlan.steps) {
      if (!entry.applicable) continue;
      const lines = entry.lines || [];
      if (!lines.length) throw err('BLOCKED_BY_CHECK', `${entry.label} 没有分录行`);
      const debit = lines.reduce((s, l) => s + (l.side === 'debit' ? Number(l.amountCents) : 0), 0);
      const credit = lines.reduce((s, l) => s + (l.side === 'credit' ? Number(l.amountCents) : 0), 0);
      if (debit !== credit) throw err('BLOCKED_BY_CHECK', `${entry.label} 借贷不平：${CP.yuan(debit)} vs ${CP.yuan(credit)}`);
      const validation = W._internal.validateLinesLocal(db, { book, lines, docs: [], draftId: null, draftMeta: { closing: true }, sourceType: entry.sourceType });
      if (!validation.ok) throw err('DRAFT_INVALID', `${entry.label} 草稿校验未通过：${(validation.blockers || []).map(x => x.message).join('；')}`);
      const draftNo = VG.nextDraftNo(db, book, period);
      const draftId = insertDraft(db, {
        book, fiscalYear: Number(period.slice(0, 4)), period, voucherDate: lastDayOf(period), sourceType: entry.sourceType,
        summary: entry.summary, templateVersion: 'closing-manual-v1', template: { key: entry.key, rule: entry.rule },
        meta: { closing: true, step: entry.key, sourceType: entry.sourceType },
        totalDebitCents: debit, totalCreditCents: credit, lines,
      }, draftNo, validation);
      logOperation(db, {
        operationType: 'closing.draft.generate', objectType: 'voucher_draft', objectId: String(draftId),
        before: null, after: { draftNo, step: entry.key, amountCents: debit, lines: lines.length, planAt: snapshot.capturedAt }, operator: b.operator || 'web',
      });
      out.push({ step: entry.key, label: entry.label, draftId, draftNo, amountCents: debit, lines });
    }
    upsertPeriod(db, book, period, { plan_json: JSON.stringify(storedPlan), plan_at: snapshot.capturedAt, plan_snapshot_json: JSON.stringify(snapshot) });
    logOperation(db, {
      operationType: 'closing.plan.generate', objectType: 'closing_period', objectId: `${book}:${period}`,
      before: null, after: { drafts: out.map(x => ({ step: x.step, draftId: x.draftId, draftNo: x.draftNo, amountCents: x.amountCents })), snapshot, skipped: livePlan.steps.filter(s => !s.applicable).map(s => ({ key: s.key, reason: s.skipReason })) },
      operator: b.operator || 'web',
    });
    const after = QF.flowData({ repo: adapter(db), cfg: c, book, period });
    return { apply: true, generated: out, flow: after };
  });
}
function readRows(db, book, period) {
  return db.prepare('SELECT subject_code code, subject_name name, debit_cents dr, credit_cents cr, end_debit_cents ed, end_credit_cents ec, as_of, pulled_at FROM v3_ncc_balance WHERE book=? AND period=?').all(book, period);
}
function readNames(db, book) {
  const out = {};
  for (const r of db.prepare("SELECT code, name FROM v3_ncc_ref WHERE ref_type='subject' AND book=?").all(book)) out[String(r.code)] = String(r.name || r.code);
  return out;
}

/** 作废一张未写入的月结草稿 */
function cancelDraft({ body }) {
  const b = body || {};
  const { book, period, bc } = parseBP(b);
  assertEnabled(bc, book);
  const draftId = b.draftId != null ? Number(b.draftId) : null;
  const stepKey = b.step ? String(b.step) : null;
  const apply = b.apply === true;
  return withWriteTx((db) => {
    const cur = db.prepare('SELECT * FROM v3_closing_period WHERE book=? AND period=?').get(book, period);
    if (cur && Number(cur.locked) === 1) throw err('BLOCKED_BY_CHECK', '本月已月结并加锁，不能作废草稿');
    let d = null;
    if (draftId) d = db.prepare("SELECT * FROM voucher_draft WHERE id=? AND book=? AND period=? AND source_type LIKE 'closing_%'").get(draftId, book, period);
    else if (stepKey) {
      const def = (bc.steps || []).find(s => s.kind === 'manual' && s.key === stepKey);
      if (def) d = db.prepare("SELECT * FROM voucher_draft WHERE book=? AND period=? AND source_type=? AND status<>'cancelled' ORDER BY id DESC LIMIT 1").get(book, period, def.sourceType);
    }
    if (!d) throw err('NOT_FOUND', '找不到可作废的月结草稿');
    if (!['draft', 'exported'].includes(d.status)) throw err('DRAFT_LOCKED', `草稿状态 ${d.status} 不允许作废（已写入 NCC 的需走 NCC 删除/回退流程）`);
    if (!apply) return { apply: false, draftId: d.id, draftNo: d.draft_no, before: { status: d.status }, after: { status: 'cancelled' } };
    db.prepare("UPDATE voucher_draft SET status='cancelled', updated_at=? WHERE id=?").run(now(), d.id);
    logOperation(db, { operationType: 'closing.draft.cancel', objectType: 'voucher_draft', objectId: String(d.id), before: { status: d.status }, after: { status: 'cancelled' }, operator: b.operator || 'web' });
    return { apply: true, draftId: d.id, draftNo: d.draft_no, status: 'cancelled', flow: QF.flowData({ repo: adapter(db), cfg: cfg(), book, period }) };
  });
}

/** 刷新 NCC 当月余额（外部只读 + 本地写），记录 last_refresh_at 供门禁判断「写后已重拉」 */
async function refreshBalance({ body }) {
  const b = body || {};
  const { book, period, bc } = parseBP(b);
  assertEnabled(bc, book);
  const cur = readFlow(book, period);
  if (cur.periodState.locked) throw err('BLOCKED_BY_CHECK', '本月已月结并加锁，不能刷新余额（解锁后再操作）');
  const out = await require('./balance').refreshBalances({ body: { books: [book], period, operator: b.operator || 'web' } });
  if (!out || !out.ok) throw err('BALANCE_REFRESH_FAILED', `余额刷新未成功：${((out && out.failed) || []).join('；') || '未知原因'}`, { detail: out });
  withWriteTx((db) => {
    const ts = now();
    upsertPeriod(db, book, period, { last_refresh_at: ts });
    logOperation(db, { operationType: 'closing.balanceRefresh', objectType: 'closing_period', objectId: `${book}:${period}`, before: null, after: { pulledAt: out.results && out.results[0] && out.results[0].asOf, refreshedAt: ts }, operator: b.operator || 'web' });
  });
  return { ok: true, refresh: out, flow: readFlow(book, period) };
}

function tail(s, n = 500) { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? '…' + t.slice(-n) : t; }

function runNode(script, args, opt = {}) {
  return new Promise((resolve) => {
    let out = ''; let errOut = '';
    const child = spawn(process.execPath, [script, ...args], {
      cwd: opt.cwd || path.dirname(script), windowsHide: true,
      env: Object.assign({}, process.env, opt.env || {}),
    });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } resolve({ code: -1, stdout: out, stderr: errOut + '\n超时' }); }, opt.timeoutMs || 120000);
    child.stdout.on('data', d => { out += String(d); });
    child.stderr.on('data', d => { errOut += String(d); });
    child.on('error', e => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: errOut + '\n' + e.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout: out, stderr: errOut }); });
  });
}

/** 同步最新会话到 runtime 与用户目录两份 ncc_api（供 skill 脚本与 adjust 脚本共用） */
function syncNccSession() {
  const apiDir = SP.nccApiDir();
  const homeDir = path.join(os.homedir(), '.workbuddy', 'skills', 'ncc-voucher-entry', 'scripts', 'ncc_api');
  const dirs = [...new Set([apiDir, homeDir])].filter(d => fs.existsSync(path.join(d, 'ncc_session.json')));
  if (!dirs.length) throw err('NCC_SESSION', '找不到 ncc_session.json，请先到设置页点「刷新 NCC 会话」');
  let newest = null; let mt = 0;
  for (const d of dirs) { const f = path.join(d, 'ncc_session.json'); const m = fs.statSync(f).mtimeMs; if (m > mt) { mt = m; newest = f; } }
  for (const d of dirs) { const dest = path.join(d, 'ncc_session.json'); if (newest !== dest) { try { fs.copyFileSync(newest, dest); } catch (e) { /* ignore */ } } }
  const ageMin = Math.round((Date.now() - mt) / 60000);
  if (ageMin > 8 * 60) throw err('NCC_SESSION', `NCC 会话已过期（${Math.round(ageMin / 60)} 小时前），请先到设置页点「刷新 NCC 会话」`);
  return { apiDir, ageMin };
}

function resolveLegacyAdjust(c, book, period) {
  const adj = CP.legacyFor(c, book, period);
  if (!adj) return null;
  const db = dbm.open(c, { write: false });
  let debit = {}; let credit = {};
  try {
    const q = db.prepare("SELECT pk FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?");
    for (const [code, delta] of Object.entries(adj.debitDeltas || {})) {
      const r = q.get(book, String(code)); if (!r) throw err('BLOCKED_BY_CHECK', `遗留调平配置科目 ${code} 在账簿 ${book} 本地无档案`);
      debit[String(r.pk)] = Number(delta);
    }
    for (const [code, delta] of Object.entries(adj.creditDeltas || {})) {
      const r = q.get(book, String(code)); if (!r) throw err('BLOCKED_BY_CHECK', `遗留调平配置科目 ${code} 在账簿 ${book} 本地无档案`);
      credit[String(r.pk)] = Number(delta);
    }
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  return { payload: { debitDeltas: debit, creditDeltas: credit, note: adj.note || '' }, note: adj.note || '' };
}

function recordStepTx(db, book, period, key, s) {
  upsertStep(db, book, period, key, s);
  logOperation(db, {
    operationType: s.status === 'done' ? 'closing.transfer.done' : 'closing.step.' + s.status,
    objectType: 'closing_step', objectId: `${book}:${period}:${key}`,
    before: null, after: { status: s.status, voucherNo: s.voucher_no || null, amountCents: s.amount_cents || 0, note: s.note || null, detail: s.detail || null },
    operator: s.applied_by || 'web',
  });
}

/** 执行自定义转账某序号（序号1 内含遗留差异调平；全流程写 NCC） */
async function runTransfer({ body }) {
  const b = body || {};
  const { book, period, bc } = parseBP(b);
  assertEnabled(bc, book);
  const step = String(b.step || '');
  const def = (bc.steps || []).find(s => s.kind === 'transfer' && s.key === step);
  if (!def) throw err('PARAM_INVALID', `未知转账步骤：${step}`);
  const lockKey = `${book}:${period}`;
  if (_busy.has(lockKey)) throw err('BUSY', '该期间正在执行月结写操作，请稍候（同期间同时只允许一个动作）');
  _busy.add(lockKey);
  try {
    const c = cfg();
    const f = readFlow(book, period);
    if (!f.enabled) throw err('FORBIDDEN', '月结办理暂未开放该账簿');
    if (f.periodState.locked) throw err('BLOCKED_BY_CHECK', '本月已月结并加锁，不能执行结转（解锁后再操作）');
    if (!f.can[step]) {
      const reasons = [...(f.gates.blockers || []), ...((f.verify.checks || []).filter(x => !x.pass).map(x => `${x.label}：${x.detail}`))];
      throw err('BLOCKED_BY_CHECK', `当前不允许执行「${def.label}」：${reasons.slice(0, 6).join('；') || '前置步骤未完成'}`, { blockers: reasons });
    }
    const seq = String(def.seq || '');
    const year = String(period.slice(0, 4)); const mm = period.slice(5, 7);
    if (year !== '2026' && String((bc.transfer || {}).year || '') !== year) {
      // trans_exec.js 内固定使用 2026 年；跨年需先按同口径扩展脚本（当前只开放 2026）
      if ((bc.transfer || {}).year !== year) throw err('BLOCKED_BY_CHECK', `自定义转账脚本当前只支持 2026 年（目标 ${year}）`);
    }
    const dir = SP.skillScripts('ncc-monthly-closing');
    const preflight = path.join(dir, 'trans_preflight.js');
    const execScript = path.join(dir, 'trans_exec.js');
    const adjustScript = path.join(dir, 'adjust_transfer_lines.js');
    if (!fs.existsSync(preflight) || !fs.existsSync(execScript)) throw err('NO_TOOL', `找不到月结转账脚本（${dir}）`);
    const adjSpec = seq === '1' ? resolveLegacyAdjust(c, book, period) : null;
    if (adjSpec && !fs.existsSync(adjustScript)) throw err('NO_TOOL', `找不到遗留调平脚本：${adjustScript}`);
    const sess = syncNccSession();

    const pf = await runNode(preflight, [book, year, mm], { cwd: dir });
    const pfTxt = String(pf.stdout || '') + String(pf.stderr || '');
    if (pf.code !== 0) throw err('NCC_QUERY_FAILED', `转账预检失败（exit ${pf.code}）：${tail(pfTxt)}`);
    if (/lastexec 已覆盖目标期间但当期无凭证/.test(pfTxt)) throw err('BLOCKED_BY_CHECK', `转账预检阻断：${tail(pfTxt)}`);
    // 预检脚本按整期检查「同名结转凭证」；逐序号执行时，序号2/3 会看到本流程已完成的序号1凭证 → 只放行本流程已登记凭证号，其余照拦
    const ownNums = new Set((f.steps || []).filter(s => /^transfer_/.test(String(s.key)) && s.status === 'done' && s.voucherNo).map(s => Number(s.voucherNo)));
    const hitsAll = []; const foreignHits = [];
    if (seq === '1') {
      if (/当期已存在同名结转凭证/.test(pfTxt)) throw err('BLOCKED_BY_CHECK', `转账预检阻断：${tail(pfTxt)}`);
    } else {
      for (const ln of pfTxt.split(/\r?\n/)) {
        const hm = ln.match(/^\s*(\d+)\s*号\s+金额[\d.]+\s+(.+?)\s*$/);
        if (!hm) continue;
        hitsAll.push(Number(hm[1]));
        if (!ownNums.has(Number(hm[1]))) foreignHits.push(ln.trim());
      }
      if (/当期已有结转凭证/.test(pfTxt) && (!hitsAll.length || foreignHits.length)) throw err('BLOCKED_BY_CHECK', `转账预检阻断（存在非本流程已登记的当期结转凭证）：${tail(pfTxt)}`);
    }
    if (!/✅\s*可以执行/.test(pfTxt) && !(seq !== '1' && hitsAll.length && !foreignHits.length)) throw err('BLOCKED_BY_CHECK', `转账预检结论不明确（未给出可执行）：${tail(pfTxt)}`);

    const ex = await runNode(execScript, [book, mm, `--seq=${seq}`], { cwd: dir, timeoutMs: 180000 });
    const exTxt = String(ex.stdout || '') + String(ex.stderr || '');
    if (ex.code !== 0) throw err('NCC_WRITE_FAILED', `执行序号${seq}失败（exit ${ex.code}）：${tail(exTxt)}`);
    if (/跳过（防重复结转）/.test(exTxt)) throw err('BLOCKED_BY_CHECK', `序号${seq}被 lastexec 防重跳过：${tail(exTxt)}`);
    const m = exTxt.match(/✅\s*(\d+)号\s+日期(\S+)\s+金额([\d.]+)\s+分录(\d+)行/);
    const voucher = m ? { no: Number(m[1]), date: m[2], amountCents: Math.round(parseFloat(m[3]) * 100), lineCount: Number(m[4]) } : null;
    const empty = /无凭证生成/.test(exTxt);
    if (!voucher && !empty) throw err('NCC_WRITE_FAILED', `执行序号${seq}未解析到凭证号：${tail(exTxt)}`);

    let adjResult = null;
    if (voucher && adjSpec) {
      const ar = await runNode(adjustScript, [year, mm, String(voucher.no), JSON.stringify(adjSpec.payload)], {
        cwd: dir, timeoutMs: 120000, env: Object.assign({}, process.env, { NCC_API_DIR: sess.apiDir }),
      });
      let j = null;
      try { j = JSON.parse(String(ar.stdout || '').trim().split('\n').filter(Boolean).pop()); } catch (e) { j = null; }
      if (ar.code !== 0 || !j || j.ok !== true) {
        const msg = `序号1凭证 ${voucher.no}号已生成，但遗留调平修改失败：${tail(String(ar.stderr || '') + String(ar.stdout || ''))}`;
        withWriteTx(db => recordStepTx(db, book, period, step, {
          status: 'failed', voucher_no: voucher.no, amount_cents: voucher.amountCents, note: msg,
          detail: { voucher, adjust: adjSpec.payload, error: msg }, applied_by: b.operator || 'web', applied_at: now(),
        }));
        throw err('NCC_WRITE_FAILED', msg + '（凭证已存在，需人工核对/处理）');
      }
      adjResult = j;
    }

    // 写后必须重拉余额
    let refreshOk = true; let refreshErr = '';
    try {
      const out = await require('./balance').refreshBalances({ body: { books: [book], period, operator: b.operator || 'web' } });
      if (!out || !out.ok) { refreshOk = false; refreshErr = ((out && out.failed) || []).join('；') || '余额刷新失败'; }
    } catch (e) { refreshOk = false; refreshErr = e.message || String(e); }
    if (refreshOk) {
      withWriteTx(db => {
        const ts = now();
        upsertPeriod(db, book, period, { last_refresh_at: ts });
        logOperation(db, { operationType: 'closing.balanceRefresh', objectType: 'closing_period', objectId: `${book}:${period}`, before: null, after: { afterTransfer: seq, refreshedAt: ts }, operator: b.operator || 'web' });
      });
    } else {
      const msg = `序号${seq}已执行${voucher ? `（${voucher.no}号）` : ''}，但写后余额刷新失败：${refreshErr}；请点「刷新余额」后再继续`;
      withWriteTx(db => recordStepTx(db, book, period, step, {
        status: 'done', voucher_no: voucher ? voucher.no : null, amount_cents: voucher ? voucher.amountCents : 0,
        note: msg, detail: { voucher, adjust: adjResult, empty, refreshError: refreshErr }, applied_by: b.operator || 'web', applied_at: now(),
      }));
      throw err('NCC_WRITE_FAILED', msg);
    }

    const post = readFlow(book, period);
    if (voucher && seq === '1' && Object.keys(post.pair.end).length) {
      const msg = `序号1 ${voucher.no}号已生成，但 5501 成对未归零：${Object.entries(post.pair.end).map(([k, v]) => `${k} ${CP.yuan(v)}`).join('、')}`;
      withWriteTx(db => recordStepTx(db, book, period, step, {
        status: 'failed', voucher_no: voucher.no, amount_cents: voucher.amountCents, note: msg,
        detail: { voucher, adjust: adjResult, pairEnd: post.pair.end }, applied_by: b.operator || 'web', applied_at: now(),
      }));
      throw err('BLOCKED_BY_CHECK', msg + '；需回退后重新核算');
    }

    const note = adjSpec ? (adjSpec.note || '序号1内遗留调平') : (empty ? '无凭证生成（无结转数据，正常）' : '');
    const detail = {
      voucher, empty, adjust: adjResult,
      legacyNote: adjSpec ? adjSpec.note : null,
      pairEndAfter: post.pair.end,
      verifyAfter: voucher && seq === '3' ? post.verify : undefined,
    };
    withWriteTx(db => recordStepTx(db, book, period, step, {
      status: 'done', voucher_no: voucher ? voucher.no : null, amount_cents: voucher ? voucher.amountCents : 0,
      note, detail, applied_by: b.operator || 'web', applied_at: now(),
    }));
    const after = readFlow(book, period);
    return { ok: true, step, voucherNo: voucher ? voucher.no : null, amountCents: voucher ? voucher.amountCents : 0, adjusted: !!adjResult, note, flow: after };
  } finally { _busy.delete(lockKey); }
}

/** 完成月结：终验全过才允许加锁 */
function complete({ body }) {
  const b = body || {};
  const { book, period, bc } = parseBP(b);
  assertEnabled(bc, book);
  const apply = b.apply === true;
  const c = cfg();
  return withWriteTx((db) => {
    const f = QF.flowData({ repo: adapter(db), cfg: c, book, period });
    if (!f.enabled) throw err('FORBIDDEN', '月结办理暂未开放该账簿');
    if (f.periodState.locked) throw err('BLOCKED_BY_CHECK', '本月已月结并加锁');
    const failing = (f.verify.checks || []).filter(x => !x.pass);
    const reasons = [...(f.gates.blockers || []), ...failing.map(x => `${x.label}：${x.detail}`)];
    if (!f.can.complete || !f.verify.ok) {
      throw err('BLOCKED_BY_CHECK', `终验未通过，不能完成月结：${reasons.slice(0, 8).join('；') || '前置步骤未完成'}`, { blockers: reasons, checks: f.verify.checks });
    }
    if (!apply) return { apply: false, verify: f.verify, after: { status: 'completed', locked: 1 } };
    const ts = now();
    upsertPeriod(db, book, period, { status: 'completed', locked: 1, completed_at: ts, completed_by: b.operator || 'web', unlocked_at: null, unlock_reason: null });
    logOperation(db, { operationType: 'closing.complete', objectType: 'closing_period', objectId: `${book}:${period}`, before: { status: 'open', locked: 0 }, after: { status: 'completed', locked: 1, completedAt: ts }, operator: b.operator || 'web' });
    return { apply: true, status: 'completed', locked: true, flow: QF.flowData({ repo: adapter(db), cfg: c, book, period }) };
  });
}

/** 解锁按钮：仅最近已月结期间可解锁，必须填原因；保留所有步骤/草稿数据，解锁后须重新终验再锁 */
function unlock({ body }) {
  const b = body || {};
  const { book, period, bc } = parseBP(b);
  assertEnabled(bc, book);
  const reason = String(b.reason || '').trim();
  if (!reason) throw err('PARAM_INVALID', '解锁必须填写原因');
  if (b.apply !== true) {
    const f = readFlow(book, period);
    if (!f.periodState.locked) throw err('BLOCKED_BY_CHECK', '本月未加锁，无需解锁');
    if (!f.can.unlock) throw err('BLOCKED_BY_CHECK', '只能解锁最近一个已月结期间；若后续期间已开始办理/已月结，先处理后续期间');
    return { apply: false, before: { status: 'completed', locked: 1 }, after: { status: 'unlocked', locked: 0, reason } };
  }
  const c = cfg();
  return withWriteTx((db) => {
    const f = QF.flowData({ repo: adapter(db), cfg: c, book, period });
    if (!f.periodState.locked) throw err('BLOCKED_BY_CHECK', '本月未加锁，无需解锁');
    if (!f.can.unlock) throw err('BLOCKED_BY_CHECK', '只能解锁最近一个已月结期间；若后续期间已开始办理/已月结，先处理后续期间');
    const ts = now();
    upsertPeriod(db, book, period, { status: 'unlocked', locked: 0, unlocked_at: ts, unlock_reason: reason });
    logOperation(db, { operationType: 'closing.unlock', objectType: 'closing_period', objectId: `${book}:${period}`, before: { status: 'completed', locked: 1 }, after: { status: 'unlocked', locked: 0, reason, unlockedAt: ts }, operator: b.operator || 'web' });
    return { apply: true, status: 'unlocked', locked: false, flow: QF.flowData({ repo: adapter(db), cfg: c, book, period }) };
  });
}

/** 凭证索引滞后自愈（2026-12-29）：月结草稿写入被「凭证缺号」拦下时，先自动重拉一次 NCC 凭证索引再判。
 *  背景：2026-12-29 梅园 11 月 NCC 已有 14 号材料出库，本地索引没同步到；写社保拿到 15 号后本地出现缺 14 的假缺口，
 *  第二张（结转工资社保）被误拦。同一账簿同一期间 60 秒内只自动拉一次，避免空点刷库。 */
const GAP_SYNC_COOLDOWN_MS = 60 * 1000;
const _gapSyncAt = new Map();
function refreshVoucherIndexForGap(book, period) {
  const key = `${book}:${period}`;
  const last = _gapSyncAt.get(key) || 0;
  if (Date.now() - last < GAP_SYNC_COOLDOWN_MS) return { ok: false, cooling: true, error: '60 秒内刚自动刷新过凭证索引，仍缺号' };
  _gapSyncAt.set(key, Date.now());
  try {
    require('./syncDaily').runSource('ncc');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/** gateway 写入门禁单次判定：返回 { blockers, gap }；gap = 当期或上期凭证缺号（可能只是本地凭证索引滞后） */
function writeGateEval(draft) {
  const b = [];
  let gap = false;
  try {
    const f = readFlow(draft.book, draft.period);
    if (!f.enabled) return { blockers: ['月结办理未开放该账簿，不能写入月结草稿'], gap: false };
    if (f.periodState.locked) return { blockers: ['本月已月结并加锁，不能写入月结草稿（先解锁）'], gap: false };
    if (!['draft', 'exported'].includes(draft.status)) b.push(`草稿状态 ${draft.status} 不可写入`);
    for (const msg of (f.gates.blockers || [])) b.push(msg);
    gap = !!((f.gaps && f.gaps.current && f.gaps.current.length) || (f.gaps && f.gaps.prior && f.gaps.prior.length));
    const step = (f.steps || []).find(s => s.kind === 'manual' && s.draft && Number(s.draft.id) === Number(draft.id));
    if (!step) b.push('该月结草稿不是当前方案的有效草稿（可能已作废/需重新生成）');
    else if (!step.canWrite) b.push('当前阶段不允许写入该凭证（先看月结办理页的阻断项）');
  } catch (e) {
    b.push('月结门禁检查失败：' + (e.message || String(e)));
  }
  return { blockers: [...new Set(b)], gap };
}

/** gateway 写入前门禁（nccInsert 调用）：月结草稿只允许按当前方案且未锁期间逐张写入；
 *  因「凭证缺号」被拦时（opt.refreshVoucherIndex 可注入测试替身），先重拉 NCC 凭证索引再判一次 */
function writeGate(draft, opt) {
  if (!draft || !String(draft.source_type || '').startsWith('closing_')) return [];
  const first = writeGateEval(draft);
  if (!first.gap) return first.blockers;
  const refresh = (opt && typeof opt.refreshVoucherIndex === 'function') ? opt.refreshVoucherIndex : refreshVoucherIndexForGap;
  const r = refresh(draft.book, draft.period);
  if (!r || !r.ok) {
    if (r && r.cooling) return first.blockers;
    return [...new Set([...first.blockers, `凭证索引自动刷新失败：${(r && r.error) || '未知原因'}`])];
  }
  return writeGateEval(draft).blockers;
}

module.exports = { generateDrafts, cancelDraft, refreshBalance, runTransfer, complete, unlock, writeGate, _readFlow: readFlow };
