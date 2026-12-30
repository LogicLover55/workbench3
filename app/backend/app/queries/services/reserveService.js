'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 备用金补足服务（凭证口径，2026-11-09 用户改的口径）
 *
 * 数据流：
 *   凭证（贷方含 101201 外埠存款）+ 关联 OA 单据
 *     ── tools/build_reserve_candidates.js ──▶ data/reserve_candidates.json
 *     ── 减去 data/reserve_issued.json（历史 BYJBZ 补足表已含单据）──▶ 候选
 *   勾选凭证 → data/reserve_batch/batch_xxx.json（填表用 rows.json）
 *     ── tools/reserve_fill.js --apply ──▶ CDP 打开补足表新建页、填主表/明细行/关联文档
 *   全程不暂存、不提交：填完由用户在页面上审核后自己发起（skill 定过的结束行为）
 *
 * 与旧台账口径的差别：
 *   台账靠人工标「报销情况=备用金已支付」，库里这两个字段根本抓不到（is_offset 抓成"是 否"选项列表）。
 *   凭证科目是既成事实：贷 101201 就说明这笔钱是备用金付的，必须补回。
 */
const fs = require('../support/fs');
const path = require('node:path');
const { execFile } = require('../support/deny').child_process;

const { APP_ROOT, SNAPSHOT, OA_DATA, V21_TOOLS, snapshotPath } = require('../support/paths');
const CAND = path.join(SNAPSHOT, 'reserve_candidates.json');
const ISSUED = path.join(OA_DATA, 'reserve_issued.json');
const OVERRIDES = path.join(SNAPSHOT, 'reserve_overrides.json');
const BATCH_DIR = path.join(SNAPSHOT, 'reserve_batch');

const { all, get, run } = require('../support/db');
const audit = require('../repositories/auditRepo');
const { build, BOOK_LABEL, bookLabel } = require('./reserveCandidates');
const nowStr = () => new Date().toLocaleString('sv-SE');
const yuan = (c) => (c == null ? '' : (c / 100).toFixed(2));
function mkErr(code, message) { const e = new Error(message); e.code = code; throw e; }

/** 日志写失败绝不能拖垮服务：异步回调里抛出来会变成 uncaught，直接进程退出（2026-11-09 踩过） */
function safeAudit(payload) {
  try { audit.logOperation(payload); } catch (e) { console.error('[reserve] 写操作日志失败：', e.message); }
}

function readJson(file, dflt) {
  if (!fs.existsSync(file)) return dflt;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; }
}

/** 候选（凭证维度，实时读库）：已补单据剔掉；整张凭证的单据全补过就不出现；没挂单据的也列出
 *  @param {object} opt {book} 按账簿过滤（2026-11-11 用户第 5 条：备用金补足要分项目）
 */
function candidates(opt = {}) {
  // 每次请求都实时算（几十毫秒）——关联单据在凭证页补挂后立刻反映，不再等「重新生成」
  const b = build({ book: opt.book || null });
  const ov = readJson(OVERRIDES, {});
  const items = [];

  for (const v of b.items) {
    const vo = ov[v.id] || {};
    const docOv = vo.docs || {};
    const note = vo.note || null;

    // ① 一张单据都没关联：一直显示（带「未关联单据」提示），除非人工忽略
    if (!v.linked) {
      items.push({
        ...v,
        docs: [], docCount: 0, totalCents: 0,
        status: vo.status === 'skip' || vo.status === 'issued' ? vo.status : 'nolink',
        skipped: vo.status === 'skip', note,
        amountCents: v.bankCents,
      });
      continue;
    }

    const docs = (v.docs || []).filter((d) => !docOv[d.docNo]);
    if (vo.status === 'skip' || vo.status === 'issued') {
      items.push({
        ...v, docs: v.docs || [], docCount: (v.docs || []).length,
        totalCents: (v.docs || []).reduce((s2, x) => s2 + x.amountCents, 0),
        status: vo.status, skipped: vo.status === 'skip', note,
        amountCents: (v.docs || []).reduce((s2, x) => s2 + x.amountCents, 0),
      });
      continue;
    }
    if (!docs.length) continue;                        // 单据全被人工忽略 → 不显示
    const total = docs.reduce((s2, x) => s2 + x.amountCents, 0);
    items.push({
      ...v, docs, docCount: docs.length, totalCents: total, amountCents: total,
      status: 'pending', skipped: false, note,
      overriddenDocs: Object.keys(docOv).length,
    });
  }

  // 凭证号排序（账簿 → 期间 → 凭证号）：build() 已经是这个顺序，人工处置不打乱
  const pending = items.filter((x) => x.status === 'pending');
  const nolink = items.filter((x) => x.status === 'nolink');
  // 2026-12-23：当前账簿没有候选时，告诉页面别的账簿有没有（避免切错项目看到整表空白以为坏了）
  let otherBooks = [];
  if (!items.length && opt.book) {
    const all = build({});
    const by = new Map();
    for (const v of all.items) {
      if (v.book === opt.book) continue;
      const o = by.get(v.book) || { book: v.book, bookLabel: bookLabel(v.book), vouchers: 0, docs: 0, cents: 0 };
      o.vouchers += 1; o.docs += v.docCount; o.cents += v.totalCents;
      by.set(v.book, o);
    }
    otherBooks = [...by.values()].filter((o) => o.vouchers > 0);
  }
  return {
    empty: false,
    generatedAt: b.generatedAt,
    basis: b.basis,
    earlyUncovered: b.earlyUncovered,
    issued: b.issued,
    otherBooks,
    counts: {
      vouchers: items.length,
      nolink: nolink.length,
      nolinkCents: nolink.reduce((s2, x) => s2 + x.bankCents, 0),
      unlinked: nolink.length,
      unlinkedCents: nolink.reduce((s2, x) => s2 + x.bankCents, 0),
      pending: pending.length,
      pendingDocs: pending.reduce((s2, x) => s2 + x.docCount, 0),
      pendingCents: pending.reduce((s2, x) => s2 + x.totalCents, 0),
      skipped: items.filter((x) => x.skipped).length,
      issued: items.filter((x) => x.status === 'issued').length,
      docs: items.reduce((s2, x) => s2 + x.docCount, 0),
      cents: items.reduce((s2, x) => s2 + x.totalCents, 0),
    },
    items,
  };
}

/** 人工处置：忽略整张凭证 / 忽略某张单据 / 标记已发起（单据级或凭证级） */
function saveOverride(body) {
  const { id, status, docNo, note, reset } = body || {};
  if (!id) mkErr('BAD_REQUEST', '缺少候选 id');
  const ov = readJson(OVERRIDES, {});
  if (reset) {
    if (docNo) { if (ov[id] && ov[id].docs) delete ov[id].docs[docNo]; }
    else delete ov[id];
    fs.writeFileSync(OVERRIDES, JSON.stringify(ov, null, 1), 'utf8');
    return { ok: true, id, reset: true };
  }
  if (!['skip', 'issued', 'pending'].includes(status)) mkErr('BAD_REQUEST', '状态只能是 skip / issued / pending');
  const cur = ov[id] || {};
  if (docNo) {
    cur.docs = cur.docs || {};
    if (status === 'pending') delete cur.docs[docNo]; else cur.docs[docNo] = status;
  } else {
    if (status === 'pending') delete cur.status; else cur.status = status;
  }
  if (note != null) cur.note = note;
  ov[id] = cur;
  fs.writeFileSync(OVERRIDES, JSON.stringify(ov, null, 1), 'utf8');
  return { ok: true, id, status, docNo: docNo || null };
}

/** 重新生成候选（读库；--with-issued 先回 OA 抓历史补足表） */
function refresh(body) {
  const withIssued = body && body.withIssued === true;
  const apply = body && body.apply === true;
  if (!apply) {
    return { apply: false, hint: withIssued
      ? '预览说明：正式刷新会先回 OA 抓取历史备用金补足表（3 张，约 10 秒），再按凭证重算候选。'
      : '预览说明：正式刷新只读本地库重算候选（几秒）。历史补足表用上次抓的结果。' };
  }
  fs.mkdirSync(BATCH_DIR, { recursive: true });
  const steps = withIssued
    ? [path.join(V21_TOOLS, 'fetch_reserve_issued.js'), path.join(V21_TOOLS, 'build_reserve_candidates.js')]
    : [path.join(V21_TOOLS, 'build_reserve_candidates.js')];
  const runStep = (i) => {
    if (i >= steps.length) {
      const c = candidates();
      safeAudit({
        operationType: 'reserve_refresh', objectType: 'reserve_candidates', objectId: 'candidates',
        after: { vouchers: c.counts && c.counts.pending, docs: c.counts && c.counts.pendingDocs, at: nowStr() },
        operator: 'api',
      });
      return;
    }
    execFile(process.execPath, [steps[i]], { cwd: APP_ROOT, timeout: 300000 }, (err, stdout, stderr) => {
      if (err) {
        safeAudit({
          operationType: 'reserve_refresh_failed', objectType: 'reserve_candidates', objectId: 'candidates',
          after: { error: String(err.message).slice(0, 500), output: String(stdout + stderr).slice(0, 1500), at: nowStr() },
          operator: 'api',
        });
        return;
      }
      runStep(i + 1);
    });
  };
  runStep(0);
  return { apply: true, hint: withIssued ? '已在后台刷新（抓历史表 + 重算候选），约 15 秒后点「刷新读取」。' : '已在后台重算候选，几秒后点「刷新读取」。' };
}

/** 生成填表数据（rows.json）：dry-run 返回预览，apply 需逐字输入金额合计 */
function createBatch(body) {
  const { ids, confirm, apply, periodFrom, periodTo } = body || {};
  if (!Array.isArray(ids) || !ids.length) mkErr('BAD_REQUEST', '未勾选任何凭证');
  const c = candidates();
  const nolinkPicked = (c.items || []).filter((x) => ids.includes(x.id) && x.status === 'nolink');
  if (nolinkPicked.length) {
    mkErr('BAD_REQUEST', `有 ${nolinkPicked.length} 张凭证还没关联 OA 单据（${nolinkPicked.map((x) => x.period + ' 记-' + x.voucherNo).join('、')}），先点「去关联」挂上单据`);
  }
  const picked = (c.items || []).filter((x) => ids.includes(x.id) && x.status === 'pending');
  if (!picked.length) mkErr('BAD_REQUEST', '勾选的凭证没有可发起单据（可能已忽略/已发起），请刷新后重选');
  if (picked.length !== ids.length) mkErr('BAD_REQUEST', '有凭证已失效（状态变了），请刷新后重选');
  const noDoc = picked.filter((x) => !x.docCount);
  if (noDoc.length) mkErr('BAD_REQUEST', `有 ${noDoc.length} 张凭证还没关联单据（${noDoc.map((x) => x.period + ' 记-' + x.voucherNo).join('、')}），先点「去关联」挂上单据`);
  // 2026-11-11 用户第 5 条：补足表按账簿走，一个批次只能是同一项目
  const bookSet = new Set(picked.map((x) => x.book));
  if (bookSet.size > 1) {
    mkErr('BAD_REQUEST', `勾选的凭证跨了 ${bookSet.size} 个账簿（${[...bookSet].map((b) => (BOOK_LABEL[b] || b)).join('、')}），备用金补足表按项目分开做，请只选同一项目`);
  }

  const docs = [];
  for (const v of picked) for (const d of v.docs) docs.push({ voucherId: v.id, book: v.book, bookLabel: v.bookLabel, ...d });
  // 补足表明细按**业务日期升序**排（同日期按付款日期、单号），不按付款时间也不按凭证顺序
  // 2026-11-10：过去是「按凭证分组、组内按日期」，多张凭证合并时整表会出现 10 处逆序
  const cmp = (a, b) => String(a.date || '').localeCompare(String(b.date || ''))
    || String(a.payDate || '').localeCompare(String(b.payDate || ''))
    || String(a.docNo || '').localeCompare(String(b.docNo || ''));
  docs.sort(cmp);
  const totalCents = docs.reduce((s, x) => s + x.amountCents, 0);
  const payDates = docs.map((d) => d.payDate).filter(Boolean).sort();
  const meta = {
    book: picked[0].book, bookLabel: picked[0].bookLabel,
    periodFrom: periodFrom || payDates[0] || '',
    periodTo: periodTo || payDates[payDates.length - 1] || '',
    total: yuan(totalCents),
  };

  if (apply !== true) {
    return {
      apply: false, docCount: docs.length, totalCents, totalText: yuan(totalCents), meta,
      items: docs.map((d) => ({ docNo: d.docNo, date: d.date, person: d.person, kind: d.kind, amount: yuan(d.amountCents), summary: d.summary })),
    };
  }
  if (String(confirm || '').trim() !== yuan(totalCents)) {
    mkErr('CONFIRM_MISMATCH', `确认文本不符：请输入本批合计 ${yuan(totalCents)}`);
  }
  fs.mkdirSync(BATCH_DIR, { recursive: true });
  const stamp = nowStr().replace(/[-: ]/g, '').slice(0, 14);
  const rowsPath = path.join('data', 'reserve_batch', `batch_${stamp}.json`);
  fs.writeFileSync(snapshotPath(rowsPath), JSON.stringify({ meta, docs: docs.map((d) => ({
    voucherId: d.voucherId, docNo: d.docNo, fdId: d.fdId, title: d.title,
    date: d.date, person: d.person, payDate: d.payDate, amountCents: d.amountCents,
    kind: d.kind, summary: d.summary,
  })) }, null, 1), 'utf8');

  const info = run(`INSERT INTO reserve_batch(status,rows_path,total_cents,item_count,confirm_text,started_at) VALUES('pending',?,?,?,?,?)`,
    [rowsPath, totalCents, docs.length, String(confirm).trim(), nowStr()]);
  const batchId = Number(info.lastInsertRowid || get('SELECT MAX(id) id FROM reserve_batch').id);
  for (const d of docs) {
    run(`INSERT INTO reserve_batch_item(batch_id,voucher_id,doc_no,fd_id,kind,person,business_date,pay_date,summary,amount_cents,status)
         VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`,
      [batchId, d.voucherId, d.docNo, d.fdId, d.kind, d.person, d.date, d.payDate, d.summary, d.amountCents]);
  }
  return { apply: true, batchId, docCount: docs.length, totalCents, totalText: yuan(totalCents), rowsPath, meta };
}

/** 执行：调 tools/reserve_fill.js --apply（打开补足表新建页 → 填主表/行/关联；不暂存） */
function runBatch(batchId) {
  const b = get('SELECT * FROM reserve_batch WHERE id=?', [batchId]);
  if (!b) mkErr('NOT_FOUND', '批次不存在');
  if (b.status === 'running') mkErr('BUSY', '该批次正在填表');
  if (b.status === 'done') mkErr('DONE', '该批次已填过，如需重来请新建批次（避免重复建单）');
  const script = path.join(V21_TOOLS, 'reserve_fill.js');
  if (!fs.existsSync(script)) mkErr('NO_TOOL', '找不到填表脚本 tools/reserve_fill.js');
  run(`UPDATE reserve_batch SET status='running', started_at=? WHERE id=?`, [nowStr(), batchId]);

  const child = execFile(process.execPath, [script, b.rows_path, '--apply'], { cwd: APP_ROOT, timeout: 900000 }, (err, stdout, stderr) => {
    const out = String(stdout || '') + String(stderr || '');
    const m = out.match(/回读：\s*(\{[^}]*\})/);
    let bad = [];
    let verify = null;
    if (m) { try { verify = JSON.parse(m[1]); bad = verify.bad || []; } catch (e) { /* 回读解析失败不挡结果 */ } }
    const items = all('SELECT * FROM reserve_batch_item WHERE batch_id=? ORDER BY id', [batchId]);
    items.forEach((it, idx) => {
      const ok = !err && !bad.includes(idx);
      run(`UPDATE reserve_batch_item SET status=?, result_json=? WHERE id=?`,
        [ok ? 'ok' : 'failed', JSON.stringify({ at: nowStr(), bad: bad.includes(idx) }).slice(0, 400), it.id]);
    });
    const failed = bad.length || (err ? items.length : 0);
    run(`UPDATE reserve_batch SET status=?, message=?, finished_at=? WHERE id=?`, [
      err ? 'failed' : 'done',
      (err ? '填表报错：' + String(err.message).slice(0, 300) : `已填 ${items.length} 行，回读异常 ${bad.length} 行`) +
        '（页面未暂存，请人工核对后自己发起）',
      nowStr(), batchId,
    ]);
    safeAudit({
      operationType: err ? 'reserve_fill_failed' : 'reserve_fill', objectType: 'reserve_batch', objectId: batchId,
      after: { ok: !err, output: out.slice(-1500), at: nowStr() }, operator: 'api',
    });
  });
  return { ok: true, batchId, pid: child.pid, hint: '填表已在后台启动：会开一张补足表新建页并逐行写入（约 1-3 分钟）。填完页面不会暂存，请你核对后自己发起。' };
}

/** 作废批次：填表只是"把页面填好"，没暂存就等于没发起；记录留着审计，但不再当作进度 */
function voidBatch(batchId) {
  const b = get('SELECT * FROM reserve_batch WHERE id=?', [batchId]);
  if (!b) mkErr('NOT_FOUND', '批次不存在');
  if (b.status === 'running') mkErr('BUSY', '该批次正在填表，等它跑完再作废');
  if (b.status === 'void') return { ok: true, batchId, status: 'void', hint: '这条已经作废过了' };
  run(`UPDATE reserve_batch SET status='void', message=?, finished_at=? WHERE id=?`,
    [`已作废（原状态 ${b.status}）：填表不等于发起，页面没暂存就等于没发，可重新勾选再填`, nowStr(), batchId]);
  run(`UPDATE reserve_batch_item SET status='void' WHERE batch_id=?`, [batchId]);
  safeAudit({ operationType: 'reserve_batch_void', objectType: 'reserve_batch', objectId: batchId, before: { status: b.status }, operator: 'api' });
  return { ok: true, batchId, status: 'void', hint: '已作废，这张凭证回到候选可重新勾选' };
}

function batchDetail(batchId) {
  const b = get('SELECT * FROM reserve_batch WHERE id=?', [batchId]);
  if (!b) return null;
  const items = all('SELECT * FROM reserve_batch_item WHERE batch_id=? ORDER BY id', [batchId]);
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(path.join(APP_ROOT, b.rows_path), 'utf8')).meta; } catch (e) { meta = null; }
  return { ...b, totalText: yuan(b.total_cents), meta, items: items.map((x) => ({ ...x, amountText: yuan(x.amount_cents) })) };
}

function batches() {
  return { items: all('SELECT * FROM reserve_batch ORDER BY id DESC LIMIT 20').map((b) => ({
    ...b, totalText: yuan(b.total_cents),
  })) };
}

/** 历史已补台账（供「对比」按钮展示） */
function issued() {
  const j = readJson(ISSUED, null);
  if (!j) return { empty: true, message: '还没抓过历史补足表，点「抓取历史补足表」' };
  return {
    empty: false, generatedAt: j.generatedAt,
    formCount: j.formCount, itemCount: j.itemCount, docCount: j.issuedCount,
    forms: (j.forms || []).map((f) => ({
      docNo: f.docNo, createTime: f.createTime, status: f.status,
      itemCount: (f.items || []).length, total: f.total,
      periodFrom: f.periodFrom, periodTo: f.periodTo,
    })),
  };
}

module.exports = { candidates, saveOverride, refresh, createBatch, runBatch, voidBatch, batchDetail, batches, issued };
