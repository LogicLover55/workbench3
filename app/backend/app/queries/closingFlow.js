'use strict';
/**
 * 月结办理 · 只读视图（GET /api/closing/flow）
 *   同一个 flowData 也被 localwrite/closing_flow.js 用作「动作前门禁」，保证页面看到的状态与后端拒绝一致。
 * 口径（2026-12-22 用户确认）：
 *   - 顺序：手工草稿（材料出库/社保/工资社保/税金）→ 序号1 → 序号2 → 序号3 → 终验 → 完成月结（加锁）
 *   - 每次写入 NCC 后必须重拉当月余额并核对；未重拉前禁止下一步；
 *   - 序号1 后禁止再补手工凭证；序号1 可按 legacyAdjust 配置调平期初遗留差异（差异记数据库备注，不另做调整凭证）；
 *   - 上期未结平（损益/1403/222102-109/5501成对）不允许开本期；唯一例外=已登记 legacyAdjust 且与上期成对差异完全抵消；
 *   - OA 侧只提示不强制、不参与本页门禁（见月结检查清单）。
 */
const CP = require('../../domain/rules/closingPlan');

const parseJson = (s, dft) => { if (!s) return dft; try { return JSON.parse(s); } catch (e) { return dft; } };
const minuteOf = (s) => String(s || '').slice(0, 16);
const todayLocal = () => {
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const lastDayOf = (period) => {
  const [y, m] = String(period).split('-').map(Number);
  return `${y}-${String(m).padStart(2, '0')}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};

function gapOf(vouchers) {
  const set = new Set((vouchers || []).map(v => Number(v.voucher_no)).filter(Number.isFinite));
  if (!set.size) return [];
  const max = Math.max(...set); const miss = [];
  for (let i = 1; i <= max; i++) if (!set.has(i)) miss.push(i);
  return miss;
}

function projectNameOf(cfg, book) {
  const b = (cfg.books && cfg.books.books || []).find(x => x.key === book);
  if (!b) return '';
  if (b.auxProject) return String(b.auxProject).trim();
  if (b.yishui && b.yishui.proName) return String(b.yishui.proName).trim();
  if (b.ncc && b.ncc.name) return String(b.ncc.name).replace(/[-－]基准账簿$/, '').trim();
  return '';
}

/**
 * @param {{repo:{all:Function}, cfg:object, book:string, period:string, today?:string}} opt
 */
function flowData({ repo, cfg, book, period, today }) {
  const cfgSteps = (cfg.rules && cfg.rules.closingSteps) || {};
  const bcfg = (cfg.books && cfg.books.books || []).find(b => b.key === book);
  const label = (bcfg && bcfg.label) || book;
  const scfg = (cfgSteps.books || {})[book];
  const enabled = !!(scfg && scfg.enabled);
  const todayS = today || todayLocal();
  const all = (sql, params) => {
    try { return repo.all(sql, params || []); }
    catch (e) { if (/no such table/i.test(String(e.message || e))) return []; throw e; }
  };
  const p = period;
  if (!/^\d{4}-\d{2}$/.test(String(p || ''))) {
    return { ok: false, book, label, period: p, enabled, error: '期间格式应为 YYYY-MM' };
  }
  // 历史已结转期间（2026-05~09 原流程已结转）：只读归档，不参与新办理门禁，不显示「未过」
  const histCfg = (scfg && scfg.history) || null;
  const historical = !!(histCfg && Array.isArray(histCfg.closedPeriods) && histCfg.closedPeriods.includes(p));
  const histNote = historical ? String(histCfg.note || '历史月份已结转归档（不参与月结办理）') : '';
  const SEQ_SUMMARY_RE = { '1': /合同履约成本转主营业务成本/, '2': /收入结转本年利润/, '3': /成本费用税金结转本年利润/ };
  const rowsRaw = all('SELECT subject_code code, subject_name name, debit_cents dr, credit_cents cr, end_debit_cents ed, end_credit_cents ec, as_of, pulled_at FROM v3_ncc_balance WHERE book=? AND period=?', [book, p]);
  const hasBalance = rowsRaw.length > 0;
  const pulledAt = rowsRaw.reduce((m, r) => { const t = String(r.pulled_at || ''); return t > m ? t : m; }, '');
  const names = {};
  for (const r of all("SELECT code, name FROM v3_ncc_ref WHERE ref_type='subject' AND book=?", [book])) names[String(r.code)] = String(r.name || r.code);
  const projectName = projectNameOf(cfg, book);

  const priorRow = all('SELECT DISTINCT period FROM v3_ncc_balance WHERE book=? AND period<? ORDER BY period DESC LIMIT 1', [book, p])[0];
  const priorPeriod = priorRow ? String(priorRow.period) : null;
  const priorRows = priorPeriod ? all('SELECT subject_code code, subject_name name, debit_cents dr, credit_cents cr, end_debit_cents ed, end_credit_cents ec FROM v3_ncc_balance WHERE book=? AND period=?', [book, priorPeriod]) : [];

  const periodRow = all('SELECT * FROM v3_closing_period WHERE book=? AND period=?', [book, p])[0] || null;
  const storedPlan = periodRow && periodRow.plan_json ? parseJson(periodRow.plan_json, null) : null;
  const livePlan = CP.manualPlan({ cfg, book, rows: rowsRaw, names, projectName });
  const plan = storedPlan || livePlan;
  const planGenerated = !!storedPlan;
  const planAt = periodRow ? periodRow.plan_at : null;
  const locked = !!(periodRow && Number(periodRow.locked) === 1);
  const completed = !!(periodRow && periodRow.status === 'completed');

  const drafts = all(`SELECT id, draft_no, source_type, status, summary, voucher_date, total_debit_cents, total_credit_cents,
      lines_json, meta_json, ncc_num, ncc_pk_voucher, written_at, created_at
      FROM v3_voucher_draft WHERE book=? AND period=? AND source_type LIKE 'closing_%' ORDER BY id DESC`, [book, p]);
  const stepRows = all('SELECT * FROM v3_closing_step WHERE book=? AND period=?', [book, p]);
  const stepByKey = Object.fromEntries(stepRows.map(s => [s.step_key, s]));

  const year = Number(p.slice(0, 4)); const mm = p.slice(5, 7);
  const vouchers = all('SELECT voucher_no, voucher_date, summary, debit_cents FROM v3_ncc_voucher_active WHERE book=? AND fiscal_year=? AND period=? AND vanished_at IS NULL', [book, year, mm]);
  const curGap = gapOf(vouchers);
  const transferRe = new RegExp((scfg && scfg.transfer && scfg.transfer.transferSummaryPattern) || '合同履约成本转主营业务成本|收入结转本年利润|成本费用税金结转本年利润');
  const transferVouchers = vouchers.filter(v => transferRe.test(String(v.summary || ''))).sort((a, b) => Number(a.voucher_no) - Number(b.voucher_no));
  const doneTransferNos = stepRows.filter(s => /^transfer_/.test(s.step_key) && s.status === 'done' && s.voucher_no != null).map(s => Number(s.voucher_no));
  const unexplainedTransfers = transferVouchers.filter(v => !doneTransferNos.includes(Number(v.voucher_no)));

  const safeEntries = [];
  const enteredDrafts = drafts.filter(d => d.status === 'entered');
  const anyEntered = enteredDrafts.length > 0;
  const planPull = storedPlan && storedPlan.snapshot ? String(storedPlan.snapshot.pulledAt || '') : '';
  const planStale = !!(planGenerated && !anyEntered && hasBalance && minuteOf(planPull) !== minuteOf(pulledAt));

  // 2026-12-22：本页刷新会写 last_refresh_at（秒精度，刷新动作完成后时间），优先用它；外部刷新回退到 pulled_at 分钟粒度
  const lastRefreshAt = periodRow && periodRow.last_refresh_at ? String(periodRow.last_refresh_at) : '';
  const freshAfter = (ts) => {
    if (!ts) return true;
    if (lastRefreshAt) return String(lastRefreshAt) >= String(ts);
    if (!pulledAt) return false;
    return minuteOf(pulledAt) >= minuteOf(ts);
  };

  // step events written into NCC (draft entered / transfer applied) → require balance pull afterwards
  const writeTimes = [];
  for (const d of enteredDrafts) if (d.written_at) writeTimes.push(String(d.written_at));
  for (const s of stepRows) if (s.applied_at && (s.status === 'done' || s.status === 'failed')) writeTimes.push(String(s.applied_at));
  const lastWriteAt = writeTimes.sort().slice(-1)[0] || null;
  const balanceFresh = !lastWriteAt || freshAfter(lastWriteAt);

  const manualDefs = (scfg && scfg.steps || []).filter(s => s.kind === 'manual');
  const transferDefs = (scfg && scfg.steps || []).filter(s => s.kind === 'transfer');
  const manualSteps = [];
  for (const def of manualDefs) {
    const ps = (plan.steps || []).find(x => x.key === def.key) || { key: def.key, label: def.label, applicable: false, amountCents: 0, lines: [], blockers: [], notes: [], skipReason: '无方案' };
    const cands = drafts.filter(d => d.source_type === def.sourceType);
    const active = cands.find(d => d.status !== 'cancelled') || null;
    const cancelledAny = cands.some(d => d.status === 'cancelled');
    let status;
    if (planGenerated) {
      if ((ps.blockers || []).length) status = 'blocked';
      else if (!ps.applicable) status = 'skip';
      else if (active) {
        if (active.status === 'entered') status = freshAfter(active.written_at) ? 'done' : 'written';
        else if (active.status === 'draft' || active.status === 'exported') status = 'draft';
        else status = 'todo';
      } else status = cancelledAny ? 'cancelled' : 'todo';
    } else {
      status = (ps.blockers || []).length ? 'blocked' : (ps.applicable ? 'preview' : 'skip');
    }
    const lines = active ? parseJson(active.lines_json, ps.lines || []) : (ps.lines || []);
    manualSteps.push({
      key: def.key, label: def.label, kind: 'manual', summary: def.summary || ps.summary || '', sourceType: def.sourceType,
      status, applicable: !!ps.applicable, amountCents: active ? Number(active.total_debit_cents || 0) : Number(ps.amountCents || 0),
      lines, blockers: ps.blockers || [], notes: ps.notes || [], skipReason: ps.skipReason || null,
      stale: planStale,
      draft: active ? { id: active.id, draftNo: active.draft_no, status: active.status, nccNum: active.ncc_num == null ? null : Number(active.ncc_num), writtenAt: active.written_at || null, summary: active.summary || '' } : null,
      note: null,
    });
  }

  if (historical) for (const s of manualSteps) { s.status = 'history'; s.skipReason = '历史月份（原流程已结转）'; }
  const transferSteps = [];
  for (const def of transferDefs) {
    if (historical) {
      const hv = transferVouchers.find(v => (SEQ_SUMMARY_RE[String(def.seq)] || transferRe).test(String(v.summary || '')));
      transferSteps.push({
        key: def.key, label: def.label, kind: 'transfer', seq: def.seq,
        status: 'history', amountCents: hv ? Number(hv.debit_cents || 0) : 0,
        voucherNo: hv ? Number(hv.voucher_no) : null,
        note: hv ? `历史凭证 ${hv.voucher_no}号（${String(hv.voucher_date || '').slice(0, 10)}）` : '历史月份无同名结转凭证',
        detail: null, appliedAt: null, blockers: [], notes: [], skipReason: null,
      });
      continue;
    }
    const sr = stepByKey[def.key];
    let status = sr ? sr.status : 'todo';
    const detail = sr && sr.detail_json ? parseJson(sr.detail_json, null) : null;
    transferSteps.push({
      key: def.key, label: def.label, kind: 'transfer', seq: def.seq,
      status, amountCents: sr && sr.amount_cents != null ? Number(sr.amount_cents) : 0,
      voucherNo: sr && sr.voucher_no != null ? Number(sr.voucher_no) : null,
      note: sr && sr.note ? sr.note : null, detail,
      appliedAt: sr ? sr.applied_at : null, blockers: [], notes: [], skipReason: null,
    });
  }
  const steps = [...manualSteps, ...transferSteps];
  const manualAllDone = manualSteps.every(s => s.status === 'done' || s.status === 'skip');
  const transferDone = k => { const s = transferSteps.find(x => x.key === k); return !!(s && s.status === 'done'); };
  const allTransferDone = transferDefs.length > 0 && transferDefs.every(d => transferDone(d.key));

  const pairEnd = CP.pairDiffsEnd(rowsRaw);
  const pairCur = CP.pairDiffsCurrent(rowsRaw);
  const fiveSix = CP.fiveSixTop(rowsRaw);
  const invNet = hasBalance ? CP.netOfPrefix(rowsRaw, '1403') : 0;
  const taxBad = CP.taxRangeNonzero(rowsRaw);

  const priorBlockers = []; const priorAdvisories = []; let priorGap = [];
  if (priorRows.length) {
    const badPnl = CP.fiveSixTop(priorRows).filter(x => x.code !== '5501');
    if (badPnl.length) priorBlockers.push(`上期 ${priorPeriod} 损益类未归零：${badPnl.map(x => `${x.code} ${CP.yuan(x.net)}`).join('、')}`);
    const prevInv = CP.netOfPrefix(priorRows, '1403');
    if (prevInv !== 0) priorBlockers.push(`上期 ${priorPeriod} 原材料1403 期末余额 ${CP.yuan(prevInv)} 未结清`);
    const prevTax = CP.taxRangeNonzero(priorRows);
    if (prevTax.length) priorBlockers.push(`上期 ${priorPeriod} 应交税费222102-222109 有余额：${prevTax.map(x => `${x.code} ${CP.yuan(x.net)}`).join('、')}`);
    const lg = CP.validateLegacyAgainstPrior(cfg, book, p, priorRows);
    if (lg.has) {
      if (!lg.ok) priorBlockers.push(`上期 ${priorPeriod} ${lg.message}`);
      else {
        const txt = Object.entries(lg.prior).map(([k, v]) => `${k} ${CP.yuan(v)}`).join('、');
        priorAdvisories.push(`上期 ${priorPeriod} 5501 成对遗留差异已登记（${txt}），本期在序号1内调平（不另做调整凭证）`);
      }
    } else if (!lg.ok) priorBlockers.push(lg.message);
    const pmm = priorPeriod.slice(5, 7); const py = Number(priorPeriod.slice(0, 4));
    const pvs = all('SELECT voucher_no FROM v3_ncc_voucher_active WHERE book=? AND fiscal_year=? AND period=? AND vanished_at IS NULL', [book, py, pmm]);
    const pgap = gapOf(pvs);
    priorGap = pgap;
    if (pgap.length) priorBlockers.push(`上期 ${priorPeriod} 凭证缺号 ${pgap.length} 个（${pgap.slice(0, 10).join('、')}），先补齐`);
    // 上期属于「已审核只提示」的历史月份（closing-steps.json#history.advisoryChecks）：本期承接调整，给出提示不阻断
    if (histCfg && histCfg.advisoryChecks === true && Array.isArray(histCfg.closedPeriods) && histCfg.closedPeriods.includes(priorPeriod)) {
      priorAdvisories.push(String(histCfg.advisoryNote || `历史月份（${priorPeriod} 及以前）已审核不可修改：检查项只作提示不阻断，遗留问题在本期调整`));
    }
  }

  const blockers = [];
  const advisories = [...priorAdvisories];
  if (!enabled) blockers.push(`月结办理暂未开放账簿「${label}」（先松岭跑通）`);
  if (locked) blockers.push('本月已月结并加锁；如需修改请先点「解锁」（仅最近已月结期间可解锁）');
  if (!hasBalance) blockers.push('没有当期余额数据：先在月度结转/看板刷新 NCC 余额');
  if (hasBalance && todayS <= lastDayOf(p)) blockers.push(`期间未结束（${lastDayOf(p)} 之后才能月结办理）`);
  if (planStale) blockers.push('余额在生成草稿后发生了变化：请重新生成手工草稿（未写入的草稿会作废重算）');
  if (hasBalance && planGenerated && !anyEntered && (livePlan.blockers || []).length) blockers.push(`当前余额下取数有阻断项：${livePlan.blockers.join('；')}`);
  if (hasBalance && !planGenerated && (livePlan.blockers || []).length) blockers.push(...livePlan.blockers);
  if (hasBalance && planGenerated && !anyEntered && planStale && (livePlan.blockers || []).length) { /* already included above */ }
  if (!balanceFresh) blockers.push('最近一次写入 NCC 后尚未重拉余额核对：请点「刷新余额」后再继续');
  blockers.push(...priorBlockers);
  if (curGap.length) blockers.push(`当期凭证缺号 ${curGap.length} 个（${curGap.slice(0, 10).join('、')}）：凭证号必须连续，不允许月结`);
  if (unexplainedTransfers.length) blockers.push(`当期已存在同名结转凭证（${unexplainedTransfers.map(v => `${v.voucher_no}号`).join('、')}）：可能已在 NCC 手工结转，禁止在此基础补写手工凭证；如为补录请先回退处理`);
  if (!balanceFresh) { /* already pushed */ }

  // verify (终验)
  const checks = [
    { key: 'manual_done', label: '手工结转已完成（已写入并刷新核对 / 无需处理）', pass: manualAllDone, detail: manualSteps.filter(s => !['done', 'skip'].includes(s.status)).map(s => `${s.label}:${s.status}`).join('、') || '全部完成' },
    { key: 'transfer_done', label: '自定义转账序号1/2/3 已执行', pass: allTransferDone, detail: transferSteps.map(s => `${s.seq}:${s.status}${s.voucherNo ? '#' + s.voucherNo : ''}`).join('、') },
    { key: 'balance_fresh', label: '最近写入后已重拉余额', pass: balanceFresh, detail: balanceFresh ? `余额拉取 ${pulledAt || '-'}` : `最后写入 ${lastWriteAt} > 余额拉取 ${pulledAt || '-'}` },
    { key: 'pl_5501_pair', label: '5501 成对明细期末归零（逐对父级净额）', pass: Object.keys(pairEnd).length === 0, detail: Object.keys(pairEnd).length ? Object.entries(pairEnd).map(([k, v]) => `${k} ${CP.yuan(v)}`).join('、') : '全部为 0' },
    { key: 'pl_zero', label: '损益类 5*/6* 期末归零', pass: fiveSix.length === 0, detail: fiveSix.length ? fiveSix.map(x => `${x.code} ${CP.yuan(x.net)}`).join('、') : '全部为 0' },
    { key: 'inv_1403', label: '原材料 1403 期末归零', pass: invNet === 0, detail: `期末 ${CP.yuan(invNet)}` },
    { key: 'tax_102_109', label: '应交税费 222102–222109 期末归零', pass: taxBad.length === 0, detail: taxBad.length ? taxBad.map(x => `${x.code} ${CP.yuan(x.net)}`).join('、') : '全部为 0' },
    { key: 'voucher_gap', label: '凭证号连续（无缺号）', pass: curGap.length === 0, detail: curGap.length ? `缺号：${curGap.slice(0, 12).join('、')}` : '连续' },
  ];
  const verify = { ok: checks.every(c => c.pass), checks };

  // unlock eligibility: latest completed period and no later period started
  const latestCompleted = all("SELECT period FROM v3_closing_period WHERE book=? AND status='completed' AND locked=1 ORDER BY period DESC LIMIT 1", [book])[0];
  const laterStarted = all("SELECT period FROM v3_closing_period WHERE book=? AND period>? AND (plan_json IS NOT NULL OR status='completed') ORDER BY period LIMIT 1", [book, p])[0];
  const canUnlock = locked && !!(latestCompleted && String(latestCompleted.period) === p) && !laterStarted;

  const baseOk = enabled && !locked && hasBalance && !priorBlockers.length && !planStale && balanceFresh && !curGap.length && !unexplainedTransfers.length
    && (todayS > lastDayOf(p));
  const activeManual = manualSteps.some(s => s.draft && ['draft', 'exported'].includes(s.draft.status));
  const can = {
    refreshBalance: enabled && !locked && hasBalance && todayS > lastDayOf(p),
    generateDrafts: enabled && !locked && hasBalance && !priorBlockers.length && balanceFresh && !curGap.length && !unexplainedTransfers.length && todayS > lastDayOf(p) && !anyEntered && (livePlan.blockers || []).length === 0,
    writeDrafts: baseOk && activeManual,
    transfer_1: baseOk && manualAllDone && !transferDone('transfer_1') && !unexplainedTransfers.length,
    transfer_2: baseOk && manualAllDone && transferDone('transfer_1') && !transferDone('transfer_2') && Object.keys(pairEnd).length === 0,
    transfer_3: baseOk && manualAllDone && transferDone('transfer_2') && !transferDone('transfer_3') && taxBad.length === 0 && Object.keys(pairEnd).length === 0,
    verify: baseOk && manualAllDone && allTransferDone,
    complete: baseOk && manualAllDone && allTransferDone && verify.ok,
    unlock: canUnlock,
  };
  // per-draft writable flags
  for (const s of steps) if (s.kind === 'manual') s.canWrite = !!(baseOk && s.draft && ['draft', 'exported'].includes(s.draft.status));

  // 历史月份归档：所有动作关闭、不报阻断；结转凭证取自 NCC 同名凭证
  const historicalInfo = historical ? {
    yes: true, closed: true, note: histNote,
    vouchers: transferVouchers.map(v => ({
      no: Number(v.voucher_no), date: String(v.voucher_date || '').slice(0, 10),
      summary: String(v.summary || ''), amountCents: Number(v.debit_cents || 0),
    })),
  } : { yes: false };
  if (historical) {
    blockers.length = 0; advisories.length = 0; advisories.push(histNote);
    for (const k of Object.keys(can)) can[k] = false;
    for (const s of steps) s.canWrite = false;
  }

  return {
    book, label, period: p, enabled, today: todayS, historical: historicalInfo,
    periodState: {
      locked, completed: historical ? true : completed, historical,
      completedAt: historical ? null : (periodRow ? periodRow.completed_at : null),
      completedBy: historical ? '历史归档（原流程）' : (periodRow ? periodRow.completed_by : null),
      unlockedAt: periodRow ? periodRow.unlocked_at : null, unlockReason: periodRow ? periodRow.unlock_reason : null, note: periodRow ? periodRow.note : null,
    },
    balance: { rows: rowsRaw.length, pulledAt: pulledAt || null, asOf: rowsRaw.length ? (rowsRaw[0].as_of || null) : null, lastWriteAt, balanceFresh },
    plan: { generated: planGenerated, at: planAt, stale: planStale, blockers: plan.blockers || [], snapshot: storedPlan && storedPlan.snapshot || null },
    steps, manualAllDone, gaps: { current: curGap, prior: priorGap, unexplainedTransfers: unexplainedTransfers.map(v => ({ no: v.voucher_no, summary: v.summary })) }, transfers: { done: allTransferDone, vouchers: transferVouchers.map(v => ({ no: v.voucher_no, summary: v.summary })) },
    prior: { period: priorPeriod, blockers: priorBlockers, advisories: priorAdvisories },
    pair: { end: pairEnd, current: pairCur },
    verify: { ...verify, historical, applicable: !historical },
    gates: { ok: blockers.length === 0, blockers, advisories },
    can,
    legacy: CP.legacyFor(cfg, book, p) ? { has: true, note: CP.legacyFor(cfg, book, p).note || '' } : { has: false },
  };
}

/** GET /api/closing/flow */
function flow(q) {
  const repo = require('./_runtime').rt().repo;
  const cfg = require('./_runtime').rt().cfg;
  const { defaultBook, scopeBooks } = require('../../domain/rules/bookScope');
  const book = q && q.book ? String(q.book) : defaultBook(cfg.books);
  const books = scopeBooks(cfg.books);
  if (!books.includes(book)) {
    return { ok: false, book, enabled: false, error: `账簿 ${book} 不在范围内（可用：${books.join('/')}）` };
  }
  let period = (q && q.period) ? String(q.period) : '';
  if (!/^\d{4}-\d{2}$/.test(period)) {
    const latest = repo.all('SELECT DISTINCT period FROM v3_ncc_balance WHERE book=? ORDER BY period DESC LIMIT 1', [book])[0];
    period = latest ? String(latest.period) : '';
  }
  const out = flowData({ repo, cfg, book, period, today: (q && q.today) ? String(q.today) : undefined });
  return { ok: true, ...out };
}

module.exports = { flow, flowData, gapOf, projectNameOf, todayLocal, lastDayOf, minuteOf };
