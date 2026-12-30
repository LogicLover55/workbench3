'use strict';
/**
 * 委托付款申请（2026-12-05 起，2026-12-06 扩为 v2）
 *
 * 三段（v1）：
 *   1) refreshPlans  借 CDP 抓「已结束的资金计划单」列表 + 逐单详情 → 规则层解析 → 落 v3_entrust_plan_row
 *   2) createBatch   勾选行 → 规则层构造 payload → 写 v3_entrust_draft(pending) + 生成 fill.js 输入 JSON
 *   3) runBatch      spawn <本地路径> 逐条暂存（只暂存不提交），结果回读进 v3_entrust_draft
 *
 * v2 增补（用户 2026-12-06 口径）：
 *   ① 计划单头单独落 v3_entrust_plan_doc，带项目（book）→ 委托付款板块按项目列计划单、点击展开明细；
 *      OA 流程板块不再展示资金计划（单号前缀见 config/rules/entrust-pay.json source.excludeFromOaFlow）。
 *   ② refreshHistPays 抓历史委托付款单（含人工发起）→ v3_entrust_hist_pay：
 *      用于「已发起」额度自动扣减（防重复发起）与客商开户行/账号反查。
 *   ③ verifyBatch 批量发起后回读草稿箱标题核对（fill.js 结果只是本地回执，不是最终凭证）。
 *   ④ 资金计划调整申请（XMZJFPJHTZ）2026-12-21 接入：另一套表单（明细表 fd_3c3f3f42c7d328），
 *      用 M.parseAdjust 解析后与计划单同样落 plan_doc(is_adjust=1) / plan_row(is_adjust=1)，
 *      批准数 = 计划内批准数 + 计划外批准数，与计划明细行一样参与待选、可发起委托付款。
 *
 * 边界（用户铁律）：
 *   - 只暂存 OA 草稿，绝不提交审批；脚本里没有任何提交动作。
 *   - 金额整数分；申请金额不得超过「批准数 − 已发起（本工作台草稿 + 历史单）」。
 *   - 抓取/暂存都依赖用户手动开的 9222 Chrome，服务端不拉起浏览器。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withWriteTx, logOperation, now, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');
const M = require('../domain/rules/entrustPayMap');
const K = require('../domain/rules/_kit');

const APP = path.resolve(__dirname, '..', '..');
const FILL_DIR = process.env.WB_ENTRUST_FILL_DIR || '<本地路径>';
const IN_DIR = process.env.WB_ENTRUST_IN_DIR || path.join(FILL_DIR, 'in');
const RESULT_DIR = process.env.WB_ENTRUST_RESULT_DIR || path.join(FILL_DIR, 'results');
const SNAP = process.env.WB3_SNAP_DIR || path.join(APP, 'data', 'v21_snapshot');

const CDP = process.env.WB_CDP_PORT ? `http://127.0.0.1:${process.env.WB_CDP_PORT}` : 'http://127.0.0.1:9222';

// ---------------------------------------------------------------- CDP

async function cdpEval(expression, { timeoutMs = 90000 } = {}) {
  let tabs;
  try { tabs = await (await fetch(CDP + '/json')).json(); }
  catch (e) { throw err('OA_TODO_NO_CDP', '连不上本机 Chrome（请先把用于自动化的 Chrome 打开并登录 OA）'); }
  const tab = (tabs || []).filter(t => t.type === 'page').find(t => String(t.url || '').includes('oa-example'));
  if (!tab) throw err('OA_TODO_NO_TAB', 'Chrome 里没有打开 OA 页面（请打开 www.oa.example.com 并保持登录）');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  const pend = new Map();
  let seq = 0;
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('CDP WebSocket 连接超时')), 10000);
    ws.onopen = () => { clearTimeout(timer); res(); };
    ws.onerror = () => { clearTimeout(timer); rej(new Error('CDP WebSocket 连接失败')); };
  });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  const send = (method, params) => new Promise(r => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params: params || {} })); });
  try {
    await send('Runtime.enable');
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs });
    const res = r && r.result;
    if (res && res.exceptionDetails) throw new Error('页面内执行报错：' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || ''));
    const v = res && res.result && res.result.value;
    if (typeof v !== 'string') throw new Error('页面内没有返回字符串结果（OA 会话可能掉了）');
    return v;
  } finally { try { ws.close(); } catch (e) { /* ignore */ } }
}

/**
 * 抓「我的流程」列表（myflow=done 已办 / draft 我发起的），按单号前缀筛。
 * 返回 [{fdId,docNo,title,status,cells}]
 */
async function fetchDocList(myflow, pages, prefixes) {
  const pre = JSON.stringify(prefixes || []);
  const expr = `(async () => {
    const prefixes = ${pre};
    const out = [];
    const seen = new Set();
    for (let p = 1; p <= ${pages}; p++) {
      const r = await fetch('/km/review/km_review_main/kmReviewMain.do?method=list&myflow=${myflow}&pageno=' + p + '&rowsize=100', { credentials: 'include' });
      if (!r.ok) break;
      const html = await r.text();
      const trRe = /<tr[^>]*kmss_href="([^"]*)"[^>]*>([\\s\\S]*?)<\\/tr>/g;
      let m, n = 0;
      while ((m = trRe.exec(html))) {
        n++;
        const fdId = (m[1].match(/fdId=([0-9a-f]{32})/) || [])[1];
        if (!fdId || seen.has(fdId)) continue;
        const cells = Array.from(m[2].matchAll(/<td[^>]*>([\\s\\S]*?)<\\/td>/g)).map(x => x[1].replace(/<[^>]+>/g, '').replace(/\\s+/g, ' ').trim());
        const joined = cells.join(' ');
        const docNo = (joined.match(/([A-Z]{3,}[A-Z0-9\\-]{6,})/) || [])[1] || '';
        const hit = prefixes.length ? prefixes.some(p2 => docNo.startsWith(p2)) : true;
        if (!hit) continue;
        seen.add(fdId);
        const title = cells.filter(c => c.length > 6).sort((a, b) => b.length - a.length)[0] || '';
        const status = cells.find(c => /^(草稿|待审|审批中|审批结束|结束|已完成|已归档|撤回|作废|否决|终止)$/.test(c)) || '';
        out.push({ fdId, docNo, title, status, cells });
      }
      if (!n) break;
    }
    return JSON.stringify(out);
  })()`;
  return JSON.parse(await cdpEval(expr));
}

/**
 * 抓单张单据详情（资金计划 / 委托付款通用），页面内解析成
 * {fdId,docStatus,defs,fields,flags,rows:{<明细表前缀>:[行号]}}
 */
async function fetchRaw(fdId) {
  const expr = `(async () => {
    const html = await (await fetch('/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${fdId}', { credentials: 'include' })).text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const fields = {}, flags = {}, defs = [];
    doc.querySelectorAll('[name^="extendDataFormInfo.value("]').forEach(el => {
      const n = el.getAttribute('name').replace(/^extendDataFormInfo\\.value\\(/, '').replace(/\\)$/, '');
      const v = el.value || el.getAttribute('value') || '';
      if (v !== '') fields[n] = v;
    });
    doc.querySelectorAll('xformflag[flagid]').forEach(fl => {
      const n = fl.getAttribute('flagid');
      const c = fl.cloneNode(true);
      c.querySelectorAll('script,style').forEach(s => s.remove());
      const t = (c.textContent || '').replace(/\\s+/g, ' ').trim();
      if (t) flags[n] = t;
    });
    const re = /"name":"(fd_[0-9a-f]+(?:\\.[0-9a-f]+)?)","label":"([^"]*)","type":"[^"]*","businessType":"([^"]*)"/g;
    let m; const seen = new Set();
    while ((m = re.exec(html))) { if (seen.has(m[1])) continue; seen.add(m[1]); defs.push({ name: m[1], label: m[2], businessType: m[3] }); }
    // 明细行号按前缀分组（资金计划 fd_3c3f35095c08aa.*，调整申请 fd_3c3f3f42c7d328.*）
    const rows = {};
    const re2 = /(fd_[0-9a-f]+)\\.(\\d+)\\./g;
    let m2;
    while ((m2 = re2.exec(html))) { (rows[m2[1]] = rows[m2[1]] || new Set()).add(+m2[2]); }
    for (const k of Object.keys(rows)) rows[k] = [...rows[k]].sort((a, b) => a - b);
    let docStatus = '';
    doc.querySelectorAll('td').forEach(td => {
      if (!docStatus && (td.textContent || '').trim() === '文档状态') {
        const nx = td.nextElementSibling;
        if (nx) docStatus = (nx.textContent || '').replace(/\\s+/g, ' ').trim();
      }
    });
    return JSON.stringify({ fdId: '${fdId}', docStatus, defs, fields, flags, rows });
  })()`;
  return JSON.parse(await cdpEval(expr));
}

/** 兼容旧调用：资金计划详情（rowIndexes 已按计划明细表前缀取好） */
async function fetchPlanRaw(fdId) {
  const cfg = load();
  const table = cfg.rules.entrustPay.source.detailTable;
  const raw = await fetchRaw(fdId);
  raw.rowIndexes = (raw.rows && raw.rows[table]) || [];
  return raw;
}

/** 兼容旧签名 */
async function fetchPlanList(pages) {
  const cfg = load();
  return fetchDocList('done', pages, cfg.rules.entrustPay.source.docNoPrefixes);
}

// ---------------------------------------------------------------- 项目（账簿）归属

/** OA 财务组织名 → 3.0 项目 key（松岭/竹溪/梅园/泽林），匹配不上返回 null */
function bookOfOrgName(orgName, cfg) {
  const s = String(orgName || '');
  if (!s) return null;
  for (const b of (cfg.books.books || [])) {
    const keys = [...(b.keywords || []), b.project || ''].filter(Boolean);
    if (keys.some(k => s.includes(k))) return b.key;
  }
  return null;
}

// ---------------------------------------------------------------- 列表合并

function readSnapshotPlans() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(SNAP, 'oa_myflow.json'), 'utf8'));
    const rows = d.rows || d.docs || [];
    return rows.filter(r => /资金计划/.test(r.templateName || r.title || '') && /结束/.test(r.status || '结束'))
      .map(r => ({ fdId: r.fdId, title: r.title || '', docNo: r.docNo || '', status: r.status || '' }));
  } catch (e) { return []; }
}

/** 计划年月 >= 当前月 - monthsBack 才算「近期」 */
function recent(month, monthsBack) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return false;
  const [y, m] = month.split('-').map(Number);
  const d = new Date();
  const cur = d.getFullYear() * 12 + (d.getMonth() + 1);
  return y * 12 + m >= cur - monthsBack;
}

// ---------------------------------------------------------------- 1) 刷新资金计划

async function refreshPlans({ body = {} } = {}) {
  const cfg = load();
  const R = cfg.rules;
  const monthsBack = Number.isInteger(body.monthsBack) ? body.monthsBack : 6;
  const pages = Number.isInteger(body.pages) ? body.pages : 3;

  const listed = await fetchDocList('done', pages, R.entrustPay.source.docNoPrefixes);
  const snap = readSnapshotPlans();
  const all = new Map();
  for (const x of [...listed, ...snap]) if (x.fdId && !all.has(x.fdId)) all.set(x.fdId, x);

  const plans = [];
  const skipped = [];
  let n = 0;
  for (const item of all.values()) {
    n++;
    // 调整申请（XMZJFPJHTZ）是另一套表单：明细表前缀不同、列含义不同（计划内/计划外批准数）。
    // 2026-12-21 起接入：用 parseAdjust 解析，与计划单同样落库，可参与待选与发起委托付款。
    const isAdjust = String(item.docNo || '').startsWith(R.entrustPay.source.adjustPrefix) || /调整/.test(item.title || '');
    const skip = (why) => skipped.push({ fdId: item.fdId, docNo: item.docNo, title: item.title, why, isAdjust });
    let raw;
    try { raw = await fetchRaw(item.fdId); }
    catch (e) { skip('详情抓取失败：' + e.message); continue; }
    const status = raw.docStatus || item.status || '';
    if (status && !/结束|已完成|已归档/.test(status)) {
      skip('未结束（' + status + '）');
      continue;
    }
    // 空页面守卫：OA 返回 502 或会话失效时页面里一个字段都没有，
    // 这时绝不能继续解析（否则会把 row_count/批准数覆盖成 0，看起来像计划单被清空）
    if (!raw.defs.length && !Object.keys(raw.fields || {}).length && !Object.keys(raw.flags || {}).length) {
      skip('OA 单据打不开（返回空页面，多为 OA 服务异常或会话失效），请重登 OA 后重试');
      continue;
    }
    const detailTable = isAdjust ? R.entrustPay.adjust.detailTable : R.entrustPay.source.detailTable;
    raw.rowIndexes = (raw.rows && raw.rows[detailTable]) || [];
    let plan;
    try { plan = isAdjust ? M.parseAdjust(raw, R) : M.parsePlan(raw, R); }
    catch (e) { skip('解析失败：' + e.message); continue; }
    if (!plan.planMonth) {
      const m = String(item.title || '').match(/-(\d{4}-\d{2})-/);
      if (m) plan.planMonth = m[1];
    }
    if (!plan.docNo) plan.docNo = item.docNo || '';
    plan.book = bookOfOrgName(plan.orgName, cfg);
    plan.docStatus = status;
    plan.isAdjust = isAdjust;
    if (!recent(plan.planMonth, monthsBack)) {
      skip('计划年月超出近 ' + monthsBack + ' 个月（' + (plan.planMonth || '未知') + '）');
      continue;
    }
    plans.push(plan);
  }

  const at = now();
  const stats = withWriteTx(db => {
    const upDoc = db.prepare(`INSERT INTO v3_entrust_plan_doc
      (plan_fd_id,doc_no,plan_month,org_id,org_name,org_code,book,account_set,is_adjust,skip_reason,row_count,approved_cents,fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(plan_fd_id) DO UPDATE SET
        doc_no=COALESCE(excluded.doc_no, v3_entrust_plan_doc.doc_no),
        plan_month=COALESCE(excluded.plan_month, v3_entrust_plan_doc.plan_month),
        org_id=COALESCE(excluded.org_id, v3_entrust_plan_doc.org_id),
        org_name=COALESCE(excluded.org_name, v3_entrust_plan_doc.org_name),
        org_code=COALESCE(excluded.org_code, v3_entrust_plan_doc.org_code),
        -- 跳过分支传的是空值：不能拿空值盖掉已有的项目归属与明细统计
        book=COALESCE(excluded.book, v3_entrust_plan_doc.book),
        account_set=COALESCE(excluded.account_set, v3_entrust_plan_doc.account_set),
        is_adjust=excluded.is_adjust, skip_reason=excluded.skip_reason,
        row_count=CASE WHEN excluded.row_count > 0 THEN excluded.row_count ELSE v3_entrust_plan_doc.row_count END,
        approved_cents=CASE WHEN excluded.approved_cents > 0 THEN excluded.approved_cents ELSE v3_entrust_plan_doc.approved_cents END,
        fetched_at=excluded.fetched_at`);
    const upRow = db.prepare(`INSERT INTO v3_entrust_plan_row
      (plan_fd_id,plan_doc_no,plan_month,org_id,org_name,org_code,company_id,company_name,account_set,
       row_index,row_fd_id,subject_code,subject_name,payee_code,payee_name,team_code,team_name,
       settle_cents,paid_cents,debt_cents,apply_cents,approved_cents,note,blocked,block_reasons,warnings,fetched_at,book,
       payee_bank_account,payee_bank_name,is_adjust,approved_in_cents,approved_out_cents)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(plan_fd_id,row_index) DO UPDATE SET
        plan_doc_no=excluded.plan_doc_no, plan_month=excluded.plan_month, org_id=excluded.org_id, org_name=excluded.org_name,
        org_code=COALESCE(excluded.org_code, v3_entrust_plan_row.org_code),
        company_id=excluded.company_id, company_name=excluded.company_name, account_set=excluded.account_set,
        row_fd_id=excluded.row_fd_id, subject_code=excluded.subject_code, subject_name=excluded.subject_name,
        payee_code=excluded.payee_code, payee_name=excluded.payee_name, team_code=excluded.team_code, team_name=excluded.team_name,
        settle_cents=excluded.settle_cents, paid_cents=excluded.paid_cents, debt_cents=excluded.debt_cents,
        apply_cents=excluded.apply_cents, approved_cents=excluded.approved_cents, note=excluded.note,
        blocked=excluded.blocked, block_reasons=excluded.block_reasons, warnings=excluded.warnings, fetched_at=excluded.fetched_at,
        book=excluded.book,
        payee_bank_account=COALESCE(excluded.payee_bank_account, v3_entrust_plan_row.payee_bank_account),
        payee_bank_name=COALESCE(excluded.payee_bank_name, v3_entrust_plan_row.payee_bank_name),
        is_adjust=excluded.is_adjust, approved_in_cents=excluded.approved_in_cents, approved_out_cents=excluded.approved_out_cents`);

    // 客商银行：从历史委托付款单反查（OA 客商档案未开放接口，用真实单据值兜底）
    const bank = M.bankIndex(db.prepare('SELECT * FROM v3_entrust_hist_pay').all());
    const bankOf = (code, name) => bank.byCode[code] || bank.byName[name] || null;

    let rows = 0;
    let adjustRows = 0;
    for (const p of plans) {
      const total = p.rows.reduce((s, r) => s + (r.approvedCents || 0), 0);
      upDoc.run(p.planFdId, p.docNo || null, p.planMonth || null, p.orgId || null, p.orgName || null, p.orgCode || null,
        p.book || null, p.accountSet || null, p.isAdjust ? 1 : 0, null, p.rows.length, total, at);
      for (const r of p.rows) {
        const b = bankOf(r.payeeCode, r.payeeName);
        upRow.run(p.planFdId, p.docNo || null, p.planMonth || null, p.orgId || null, p.orgName || null, p.orgCode || null,
          p.companyId || null, p.companyName || null, p.accountSet || null,
          r.rowIndex, r.rowFdId || null, r.subjectCode || null, r.subjectName || null,
          r.payeeCode || null, r.payeeName || null, r.teamCode || null, r.teamName || null,
          r.settleCents, r.paidCents, r.debtCents, r.applyCents, r.approvedCents, r.note || null,
          r.blocked ? 1 : 0, JSON.stringify(r.blockReasons || []), JSON.stringify(r.warnings || []), at, p.book || null,
          b ? b.bankAccount || null : null, b ? b.bankName || null : null,
          p.isAdjust ? 1 : 0,
          r.approvedInCents === undefined ? null : r.approvedInCents,
          r.approvedOutCents === undefined ? null : r.approvedOutCents);
        rows++;
        if (p.isAdjust) adjustRows++;
      }
    }
    // 未结束/超期/抓取失败的单也登记单头，页面才能如实展示"为什么没进待选"
    for (const s of skipped) {
      if (!s.fdId) continue;
      const m = String(s.title || '').match(/-(\d{4}-\d{2})-/);
      const month = m ? m[1] : null;
      const bk = bookOfOrgName(s.title, cfg);
      upDoc.run(s.fdId, s.docNo || null, month, null, null, null, bk, null, s.isAdjust ? 1 : 0, s.why, 0, 0, at);
    }
    const adjustPlans = plans.filter(p => p.isAdjust).length;
    logOperation(db, { operationType: 'entrust.refresh', objectType: 'entrust_plan', objectId: 'refresh',
      before: null, after: { plans: plans.length, rows, adjustPlans, adjustRows, skipped: skipped.length, at } });
    return { plans: plans.length, rows, adjustPlans, adjustRows, skipped };
  });

  // 顺手核对本工作台发起的草稿是否还在 OA 草稿箱（用户在 OA 删掉的要释放额度）
  let reconciled = null;
  try { reconciled = await reconcileDrafts({ body: { pages } }); }
  catch (e) { reconciled = { error: e.message }; }

  return { ok: true, fetchedAt: at, scanned: n, ...stats, skipped: skipped.slice(0, 20), reconciled };
}
// ---------------------------------------------------------------- 2) 刷新历史委托付款单

/**
 * 从本地库（v3_oa_document + v3_oa_document_field）取历史委托付款单。
 * 同步已把 OA 表单字段落库（plan_month/plan_subject/payee_company/pay_amount/payee_acct_no…），
 * 所以这里不花 CDP 成本，能覆盖「别人发起、我只审批过」的单。
 */
function localHistPays(db, prefix) {
  const rows = db.prepare(`SELECT d.id, d.doc_no, d.fd_id, d.title, d.completed_at,
      f.field_key, f.field_value
    FROM v3_oa_document d JOIN v3_oa_document_field f ON f.oa_id = d.id
    WHERE d.doc_no LIKE ? ORDER BY d.id`).all(prefix + '%');
  const byId = new Map();
  for (const r of rows) {
    if (!byId.has(r.id)) byId.set(r.id, { head: r, f: {} });
    const box = byId.get(r.id);
    const k = r.field_key;
    if (!k) continue;
    const v = r.field_value == null ? '' : String(r.field_value).trim();
    if (v && !box.f[k]) box.f[k] = v;   // 同名字段可能重复出现，取第一个非空
  }
  const out = [];
  for (const { head, f } of byId.values()) {
    const payeeName = f.payee_company || f.payee_acct_name || f.nc_acct_name || '';
    const amount = K.parseCents(f.pay_amount) === null ? 0 : K.parseCents(f.pay_amount);
    if (!f.plan_month || !f.plan_subject || !payeeName) continue;
    const withdrawn = /撤回|作废|否决|终止/.test(String(head.title || ''));
    out.push({
      payFdId: head.fd_id, docNo: head.doc_no, docStatus: withdrawn ? '撤回' : (head.completed_at ? '结束' : '审批中'),
      planMonth: f.plan_month, subjectCode: f.plan_subject, subjectName: f.plan_subject_name || '',
      payeeCode: f.payee_company_no || '', payeeName,
      amountCents: amount,
      bankAccount: f.payee_acct_no || f.nc_acct_no || '',
      bankName: f.bank_name || f.nc_bank_name || '',
      applyDate: f.apply_date || '',
    });
  }
  return out;
}

/**
 * 抓我发起过的委托付款单（草稿/待审/审批中/结束），落 v3_entrust_hist_pay。
 * 顺序：先吃本地同步库（零 CDP 成本，覆盖他人发起的单）→ 再用 CDP 补齐本地没有的（新单）。
 * 本工作台自己生成的草稿已记在 v3_entrust_draft，按 oa_fd_id 排除，避免重复扣减。
 */
async function refreshHistPays({ body = {} } = {}) {
  const cfg = load();
  const R = cfg.rules;
  const prefix = R.entrustPay.histPay.docNoPrefix;
  const pages = Number.isInteger(body.pages) ? body.pages : 3;
  const skipCdp = body.localOnly === true;

  const db0 = dbm.open(cfg, { write: false });
  let ownFdIds, local, needDetail;
  try {
    ownFdIds = new Set(db0.prepare('SELECT oa_fd_id FROM v3_entrust_draft WHERE oa_fd_id IS NOT NULL').all().map(r => r.oa_fd_id));
    local = localHistPays(db0, prefix);
    // 同步过单据但没同步明细字段的单（本地 0 字段）→ 直接按 fd_id 抓详情补
    needDetail = db0.prepare(`SELECT d.fd_id, d.doc_no FROM v3_oa_document d
      WHERE d.doc_no LIKE ? AND IFNULL(d.fd_id,'') <> ''
        AND NOT EXISTS (SELECT 1 FROM v3_oa_document_field f WHERE f.oa_id = d.id AND f.field_key = 'plan_subject')`).all(prefix + '%')
      .map(r => ({ fdId: r.fd_id, docNo: r.doc_no }));
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }

  const all = new Map();
  for (const p of local) if (p.payFdId && !ownFdIds.has(p.payFdId)) all.set(p.payFdId, p);

  const skipped = [];
  if (!skipCdp) {
    const listedDraft = await fetchDocList('draft', pages, [prefix]);
    const listedDone = await fetchDocList('done', pages, [prefix]);
    const extra = new Map();
    for (const x of needDetail) if (x.fdId && !all.has(x.fdId)) extra.set(x.fdId, x);
    for (const x of [...listedDraft, ...listedDone]) if (x.fdId && !all.has(x.fdId) && !extra.has(x.fdId)) extra.set(x.fdId, x);
    for (const item of extra.values()) {
      if (ownFdIds.has(item.fdId)) { skipped.push({ fdId: item.fdId, docNo: item.docNo, why: '本工作台生成的草稿（已单独计账）' }); continue; }
      let raw;
      try { raw = await fetchRaw(item.fdId); }
      catch (e) { skipped.push({ fdId: item.fdId, docNo: item.docNo, why: '详情抓取失败：' + e.message }); continue; }
      if (!raw.defs.length && !Object.keys(raw.fields || {}).length && !Object.keys(raw.flags || {}).length) {
        skipped.push({ fdId: item.fdId, docNo: item.docNo, why: 'OA 单据打不开（返回空页面，多为 OA 服务异常或会话失效）' });
        continue;
      }
      const p = M.parsePayDoc(raw, R);
      if (!p.docNo) p.docNo = item.docNo || '';
      if (!p.docStatus) p.docStatus = item.status || '';
      if (!p.planMonth) {
        const m = String(item.title || '').match(/-(\d{4}-\d{2})-/);
        if (m) p.planMonth = m[1];
      }
      if (!p.planMonth || !p.subjectCode || !p.payeeName) {
        skipped.push({ fdId: item.fdId, docNo: p.docNo, why: `关键字段缺失（月份=${p.planMonth || '空'} 科目=${p.subjectCode || '空'} 收款方=${p.payeeName || '空'}）` });
        continue;
      }
      all.set(p.payFdId, p);
    }
  }

  const pays = [...all.values()];
  const at = now();
  withWriteTx(db => {
    const up = db.prepare(`INSERT INTO v3_entrust_hist_pay
      (pay_fd_id,doc_no,doc_status,plan_month,subject_code,subject_name,payee_code,payee_name,amount_cents,bank_account,bank_name,apply_date,fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(pay_fd_id) DO UPDATE SET
        doc_no=excluded.doc_no, doc_status=excluded.doc_status, plan_month=excluded.plan_month,
        subject_code=excluded.subject_code, subject_name=excluded.subject_name,
        payee_code=excluded.payee_code, payee_name=excluded.payee_name, amount_cents=excluded.amount_cents,
        bank_account=excluded.bank_account, bank_name=excluded.bank_name, apply_date=excluded.apply_date, fetched_at=excluded.fetched_at`);
    for (const p of pays) {
      up.run(p.payFdId, p.docNo || null, p.docStatus || null, p.planMonth || null, p.subjectCode || null, p.subjectName || null,
        p.payeeCode || null, p.payeeName || null, p.amountCents || 0, p.bankAccount || null, p.bankName || null, p.applyDate || null, at);
    }
    logOperation(db, { operationType: 'entrust.hist.refresh', objectType: 'entrust_hist_pay', objectId: 'refresh',
      before: null, after: { local: local.length, pays: pays.length, skipped: skipped.length, at } });
  });

  // 顺手回收：OA 里删掉的草稿 / 卡死的 pending 都要释放额度
  let reconciled = null;
  try { reconciled = await reconcileDrafts({ body: { pages } }); }
  catch (e) { reconciled = { error: e.message }; }

  return { ok: true, fetchedAt: at, local: local.length, pays: pays.length, skipped: skipped.slice(0, 20), reconciled };
}

/**
 * 草稿回收核对：OA 里删掉的草稿不能继续占额度。
 * 本工作台记的是 status='saved' + oa_fd_id，用户在 OA 草稿箱删掉后本地不会自己知道，
 * 所以每次刷新都拿「我发起的」实时列表比对，找不到的软标记成 vanished（不删行，留痕）。
 */
async function reconcileDrafts({ body = {} } = {}) {
  const cfg = load();
  const pages = Number.isInteger(body.pages) ? body.pages : 3;
  const staleMin = Number.isInteger(body.staleMinutes) ? body.staleMinutes : 10;
  const docs = await fetchDocList('draft', pages, []);
  const live = new Set(docs.map(d => d.fdId));

  const db0 = dbm.open(cfg, { write: false });
  let rows;
  try {
    rows = db0.prepare("SELECT id,batch_id,plan_fd_id,row_index,amount_cents,oa_fd_id,status,created_at FROM v3_entrust_draft WHERE status IN ('saved','pending')").all();
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }

  // ① 已暂存但 OA 草稿箱找不到 → 用户在 OA 删了，释放额度
  const gone = rows.filter(x => x.status === 'saved' && x.oa_fd_id && !live.has(x.oa_fd_id));
  // ② 一直 pending 且超过 staleMin 分钟还没拿到 fdId → fill.js 没跑成（OA 502/脚本崩），也要释放
  const cutoff = new Date(Date.now() - staleMin * 60000);
  const pad = n => String(n).padStart(2, '0');
  const cutText = `${cutoff.getFullYear()}-${pad(cutoff.getMonth() + 1)}-${pad(cutoff.getDate())} ${pad(cutoff.getHours())}:${pad(cutoff.getMinutes())}:${pad(cutoff.getSeconds())}`;
  const stale = rows.filter(x => x.status === 'pending' && !x.oa_fd_id && String(x.created_at || '') < cutText);

  if (gone.length || stale.length) {
    const at = now();
    withWriteTx(db => {
      const upGone = db.prepare("UPDATE v3_entrust_draft SET status='vanished', error=?, verify_status='vanished', verify_at=? WHERE id=? AND status='saved'");
      for (const g of gone) upGone.run('OA 草稿箱已不存在（已在 OA 删除），额度已释放', at, g.id);
      const upStale = db.prepare("UPDATE v3_entrust_draft SET status='failed', error=?, verify_at=? WHERE id=? AND status='pending'");
      for (const g of stale) upStale.run(`执行超时未生成草稿（${staleMin} 分钟无回执，fill.js 可能因 OA 异常中断），额度已释放`, at, g.id);
      logOperation(db, { operationType: 'entrust.draft.reconcile', objectType: 'entrust_batch', objectId: 'reconcile',
        before: { saved: rows.filter(x => x.status === 'saved').length, pending: rows.filter(x => x.status === 'pending').length },
        after: { vanished: gone.length, stale: stale.length, docs: [...gone, ...stale].map(g => g.oa_fd_id || g.batch_id) } });
    });
  }
  return { ok: true, scanned: rows.length, vanished: gone.length, stale: stale.length,
    items: [...gone.map(g => ({ ...g, how: 'OA 草稿已删除' })), ...stale.map(g => ({ ...g, how: 'pending 超时' }))]
      .map(g => ({ batchId: g.batch_id, planFdId: g.plan_fd_id, rowIndex: g.row_index, amountCents: g.amount_cents, oaFdId: g.oa_fd_id, how: g.how })) };
}

// ---------------------------------------------------------------- 3) 读待选（按计划单层级）
/**
 * 明细行 + 额度分配（本工作台草稿 + 历史单）。
 * 注意：分配必须按**全量**算——同一客商同一科目可能跨项目、跨计划单出现，
 * 只按当前项目算会把历史单金额重复分配给多本书，导致可发额度虚高。
 * 项目/月份过滤只在分配完之后做。
 */
function usageRows(db, R) {
  const rows = db.prepare(`SELECT * FROM v3_entrust_plan_row
    ORDER BY plan_month DESC, plan_fd_id, row_index`).all().map(r => ({
    planFdId: r.plan_fd_id, planDocNo: r.plan_doc_no, planMonth: r.plan_month,
    orgId: r.org_id, orgName: r.org_name, orgCode: r.org_code || '', book: r.book,
    rowIndex: r.row_index, rowFdId: r.row_fd_id,
    subjectCode: r.subject_code, subjectName: r.subject_name,
    payeeCode: r.payee_code, payeeName: r.payee_name, teamName: r.team_name,
    settleCents: r.settle_cents, paidCents: r.paid_cents, debtCents: r.debt_cents,
    applyCents: r.apply_cents, approvedCents: r.approved_cents,
    isAdjust: !!r.is_adjust,
    approvedInCents: r.approved_in_cents === undefined ? null : r.approved_in_cents,
    approvedOutCents: r.approved_out_cents === undefined ? null : r.approved_out_cents,
    note: r.note, blocked: !!r.blocked,
    blockReasons: JSON.parse(r.block_reasons || '[]'),
    warnings: JSON.parse(r.warnings || '[]'),
    bankAccount: r.payee_bank_account || '', bankName: r.payee_bank_name || '',
    fetchedAt: r.fetched_at,
  }));
  const drafts = db.prepare("SELECT plan_fd_id,row_index,amount_cents FROM v3_entrust_draft WHERE status = 'saved'").all();
  const hist = db.prepare('SELECT * FROM v3_entrust_hist_pay').all();
  const u = M.allocateUsage(rows, drafts, hist, R);
  // 客商开户行/账号：读取时按历史单实时反查（比刷新时写死更稳，历史单后补也能立刻生效）
  const bank = M.bankIndex(hist);
  const out = u.rows.map(r => {
    const b = bank.byCode[r.payeeCode] || bank.byName[r.payeeName] || null;
    return b ? { ...r, bankAccount: b.bankAccount || r.bankAccount, bankName: b.bankName || r.bankName, bankSource: b.sourceDocNo } : r;
  });
  return { rows: out, unmatched: u.unmatched, histTotalCents: hist.reduce((s, h) => s + (h.amount_cents || 0), 0) };
}

/** 计划单列表（含明细），供前端「计划单 → 展开明细」层级展示；调整申请单默认一并列出（isAdjust=true） */
function planDocs({ book = null, month = null, includeAdjust = true } = {}) {
  const cfg = load();
  const db = dbm.open(cfg, { write: false });
  try {
    const where = ['1=1'];
    const args = [];
    if (book) { where.push('book = ?'); args.push(book); }
    if (month) { where.push('plan_month = ?'); args.push(month); }
    if (!includeAdjust) where.push('is_adjust = 0');
    const docs = db.prepare(`SELECT * FROM v3_entrust_plan_doc WHERE ${where.join(' AND ')}
      ORDER BY plan_month DESC, doc_no DESC`).all(...args);
    const u = usageRows(db, cfg.rules);
    const rows = u.rows.filter(r => (!book || r.book === book) && (!month || r.planMonth === month));
    const byPlan = new Map();
    for (const r of rows) {
      if (!byPlan.has(r.planFdId)) byPlan.set(r.planFdId, []);
      byPlan.get(r.planFdId).push(r);
    }
    const out = docs.map(d => {
      const list = byPlan.get(d.plan_fd_id) || [];
      const approved = list.reduce((s, r) => s + (r.approvedCents || 0), 0);
      const used = list.reduce((s, r) => s + (r.usedCents || 0), 0);
      const drafted = list.reduce((s, r) => s + (r.draftedCents || 0), 0);
      const histUsed = list.reduce((s, r) => s + (r.histCents || 0), 0);
      return {
        planFdId: d.plan_fd_id, docNo: d.doc_no, planMonth: d.plan_month,
        orgId: d.org_id, orgName: d.org_name, book: d.book, accountSet: d.account_set,
        isAdjust: !!d.is_adjust, skipReason: d.skip_reason || '',
        rowCount: list.length, approvedCents: approved, usedCents: used, draftedCents: drafted, histUsedCents: histUsed,
        availableCents: Math.max(0, approved - used),
        fetchedAt: d.fetched_at,
        rows: list,
      };
    });
    // unmatched：历史单里扣不掉的金额（跨项目/跨计划单也扣不完），页面显式提示人工核对
    // others：orgName 匹配不上四本账簿的单（如示例客户C），当前项目筛选下不显示，但数量如实告知
    const others = db.prepare("SELECT COUNT(*) AS n FROM v3_entrust_plan_doc WHERE IFNULL(book,'') = '' AND row_count > 0").get();
    return { fetchedAt: out.length ? out[0].fetchedAt : null, book, docs: out, unmatched: u.unmatched, histTotalCents: u.histTotalCents, otherProjectDocs: others.n || 0 };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** 兼容 v1：扁平待选行 */
function rows({ month = null, book = null, includeBlocked = false } = {}) {
  const cfg = load();
  const db = dbm.open(cfg, { write: false });
  try {
    const u = usageRows(db, cfg.rules);
    const list = u.rows.filter(r => (!book || r.book === book) && (!month || r.planMonth === month));
    const out = includeBlocked ? list : list.filter(r => !r.blocked);
    return { fetchedAt: out.length ? out[0].fetchedAt : null, book, histTotalCents: u.histTotalCents, unmatched: u.unmatched, rows: out };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** 某张计划单的原始明细（前端浮窗用） */
function planSource(planFdId) {
  const db = dbm.open(load(), { write: false });
  try {
    const list = db.prepare('SELECT * FROM v3_entrust_plan_row WHERE plan_fd_id = ? ORDER BY row_index').all(planFdId);
    return { planFdId, rows: list };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

// ---------------------------------------------------------------- 4) 建批次

function buildBatchId() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `EP${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * @param body { items: [{planFdId,rowIndex,amountCents?,summary?}], date? }
 */
function createBatch({ body = {} } = {}) {
  const cfg = load();
  const R = cfg.rules;
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw err('BAD_INPUT', '没有勾选任何资金计划行');
  const date = body.date || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err('BAD_INPUT', '发起日期应为 YYYY-MM-DD');

  const db0 = dbm.open(cfg, { write: false });
  let rowMap, usageMap, bank, existMap;
  try {
    const all = db0.prepare('SELECT * FROM v3_entrust_plan_row').all();
    rowMap = new Map(all.map(r => [`${r.plan_fd_id}#${r.row_index}`, r]));
    // 已发起记录（含 pending/saved/vanished）：用于挡「同金额重复发起」，
    // 以及在 OA 里删掉草稿后（vanished）复用同一行重新发起
    existMap = new Map();
    for (const d of db0.prepare('SELECT plan_fd_id,row_index,amount_cents,status,batch_id FROM v3_entrust_draft').all()) {
      const k = `${d.plan_fd_id}#${d.row_index}`;
      if (!existMap.has(k)) existMap.set(k, []);
      existMap.get(k).push(d);
    }
    // 额度按全量重算（跨项目也要算，因为同一客商可能在不同项目都有单，避免漏扣）
    const u = usageRows(db0, R);
    usageMap = new Map(u.rows.map(r => [`${r.planFdId}#${r.rowIndex}`, r]));
    bank = M.bankIndex(db0.prepare('SELECT * FROM v3_entrust_hist_pay').all());
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }

  const payloads = [];
  const problems = [];
  const usedInBatch = new Map();   // 同一行本次被勾多次（理论不会）时累计，防超发
  for (const it of items) {
    const key = `${it.planFdId}#${it.rowIndex}`;
    const r = rowMap.get(key);
    if (!r) { problems.push({ key, why: '计划行不在缓存里，请先刷新' }); continue; }
    const u = usageMap.get(key);
    const plan = {
      planFdId: r.plan_fd_id, docNo: r.plan_doc_no, planMonth: r.plan_month,
      orgId: r.org_id, orgName: r.org_name, orgCode: r.org_code || '', companyId: r.company_id, companyName: r.company_name, accountSet: r.account_set,
    };
    const row = {
      rowIndex: r.row_index, rowFdId: r.row_fd_id,
      subjectCode: r.subject_code, subjectName: r.subject_name,
      payeeCode: r.payee_code, payeeName: r.payee_name, teamCode: r.team_code, teamName: r.team_name,
      settleCents: r.settle_cents, paidCents: r.paid_cents, debtCents: r.debt_cents,
      applyCents: r.apply_cents, approvedCents: r.approved_cents,
      warnings: JSON.parse(r.warnings || '[]'), blocked: !!r.blocked, blockReasons: JSON.parse(r.block_reasons || '[]'),
    };
    const want = Number.isInteger(it.amountCents) ? it.amountCents : (u ? u.availableCents : r.approved_cents);
    const already = usedInBatch.get(key) || 0;
    const avail = Math.max(0, (u ? u.availableCents : r.approved_cents) - already);
    if (want > avail) {
      problems.push({ key, why: `申请金额 ${(want / 100).toFixed(2)} 超过可发额度 ${(avail / 100).toFixed(2)}（批准数 − 本工作台已生成 − 历史已发起）` });
      continue;
    }
    // 同金额已在别的批次里待执行/已生成 → 不重复建（vanished 的允许重发）
    const dup = (existMap.get(key) || []).find(x => x.amount_cents === want && (x.status === 'saved' || x.status === 'pending'));
    if (dup) {
      problems.push({ key, why: `该行同金额 ${(want / 100).toFixed(2)} 已在批次 ${dup.batch_id} 发起（${dup.status}），请先在 OA 核对` });
      continue;
    }
    try {
      const p = M.buildPayload(plan, row, {
        applyDate: date,
        amountCents: want,
        summary: it.summary || null,
      }, R);
      const b = bank.byCode[row.payeeCode] || bank.byName[row.payeeName] || null;
      if (b) { p.bankAccount = b.bankAccount; p.bankName = b.bankName; }
      p.bankSource = b ? b.sourceDocNo : null;
      if (!b) p.warnings.push('该客商没有历史开户行/账号，提交前需在 OA 补');
      payloads.push(p);
      usedInBatch.set(key, already + want);
    } catch (e) { problems.push({ key, why: e.message }); }
  }
  if (!payloads.length) throw err('BAD_INPUT', '没有可生成的单据：' + problems.map(p => `${p.key} ${p.why}`).join('；'));

  const batchId = buildBatchId();
  const inFile = path.join(IN_DIR, `${batchId}.json`);
  fs.mkdirSync(IN_DIR, { recursive: true });
  fs.writeFileSync(inFile, JSON.stringify(payloads, null, 1), 'utf8');

  const at = now();
  withWriteTx(db => {
    // ON CONFLICT：同一行同金额的记录若已被标记 vanished（OA 里删掉的草稿），复用该行重新发起，
    // 不新增重复行（唯一索引 (plan_fd_id,row_index,amount_cents) 保留）
    const ins = db.prepare(`INSERT INTO v3_entrust_draft
      (batch_id,plan_fd_id,row_index,row_fd_id,amount_cents,summary,oa_fd_id,status,error,created_at)
      VALUES (?,?,?,?,?,?,NULL,'pending',NULL,?)
      ON CONFLICT(plan_fd_id,row_index,amount_cents) DO UPDATE SET
        batch_id=excluded.batch_id, row_fd_id=excluded.row_fd_id, summary=excluded.summary,
        oa_fd_id=NULL, status='pending', error=NULL, created_at=excluded.created_at,
        verify_status=NULL, verify_title=NULL, verify_at=NULL`);
    for (const p of payloads) ins.run(batchId, p.planFdId, p.rowIndex, p.rowFdId || null, p.amountCents, p.summary, at);
    logOperation(db, { operationType: 'entrust.batch.create', objectType: 'entrust_batch', objectId: batchId,
      before: null, after: { items: payloads.length, date, problems } });
  });

  return { ok: true, batchId, inputFile: inFile, count: payloads.length, totalCents: payloads.reduce((s, p) => s + p.amountCents, 0), problems };
}

// ---------------------------------------------------------------- 5) 执行批次

function runBatch({ params = {}, body = {} } = {}) {
  const batchId = params.id;
  if (!batchId) throw err('BAD_INPUT', '缺批次号');
  const fill = path.join(FILL_DIR, 'fill.js');
  if (!fs.existsSync(fill)) throw err('NO_TOOL', `找不到填单脚本 ${fill}`);
  const inFile = path.join(IN_DIR, `${batchId}.json`);
  if (!fs.existsSync(inFile)) throw err('NOT_FOUND', `批次输入文件不存在：${inFile}`);

  const db0 = dbm.open(load(), { write: false });
  let pending;
  try {
    pending = db0.prepare("SELECT COUNT(*) AS n FROM v3_entrust_draft WHERE batch_id = ? AND status = 'pending'").get(batchId);
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!pending.n) throw err('DONE', '该批次没有待执行的行（可能已跑过）');

  // 子进程输出落到 results/run_<batch>.log：stdio 丢弃时脚本崩溃无从排查（2026-12-05 实测过）
  fs.mkdirSync(RESULT_DIR, { recursive: true });
  const logFile = path.join(RESULT_DIR, `run_${batchId}.log`);
  const out = fs.openSync(logFile, 'a');
  // detached: 子进程独立进程组，父进程（HTTP 服务重启/短命脚本）退出不会带走填单任务
  const child = spawn(process.execPath, [fill, inFile], { cwd: FILL_DIR, detached: true, stdio: ['ignore', out, out] });
  child.on('exit', () => { try { fs.closeSync(out); } catch (e) { /* ignore */ } });
  child.unref();
  withWriteTx(db => {
    logOperation(db, { operationType: 'entrust.batch.run', objectType: 'entrust_batch', objectId: batchId,
      before: { pending: pending.n }, after: { pid: child.pid, inputFile: inFile, logFile } });
  });
  return { ok: true, batchId, pid: child.pid, logFile, hint: 'fill.js 已在后台启动（逐条开 OA 新建页填表暂存，每条约 20-40 秒）。保持 Chrome 开着 OA，稍后刷新批次看结果。' };
}

/** 批次详情：本地 draft 行 + fill.js 结果文件合并 */
function batchDetail({ params = {} } = {}) {
  const batchId = params.id;
  const db = dbm.open(load(), { write: false });
  let list;
  try {
    list = db.prepare('SELECT * FROM v3_entrust_draft WHERE batch_id = ? ORDER BY id').all(batchId);
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  if (!list.length) throw err('NOT_FOUND', `没有批次 ${batchId}`);

  // fill.js 结果文件里 key = planFdId#rowIndex，取最新一份包含本批次 key 的结果
  let results = null;
  try {
    const files = fs.readdirSync(RESULT_DIR).filter(f => f.startsWith('结果_') && f.endsWith('.json')).sort();
    for (const f of files.reverse()) {
      const arr = JSON.parse(fs.readFileSync(path.join(RESULT_DIR, f), 'utf8'));
      const keys = new Set(list.map(x => `${x.plan_fd_id}#${x.row_index}`));
      if (arr.some(a => keys.has(a.key))) { results = { file: f, items: arr }; break; }
    }
  } catch (e) { /* 结果文件还没生成 */ }

  const byKey = new Map((results ? results.items : []).map(a => [a.key, a]));
  const items = list.map(x => {
    const key = `${x.plan_fd_id}#${x.row_index}`;
    const r = byKey.get(key);
    const status = x.status === 'vanished' ? 'vanished' : (r ? (r.ok ? 'saved' : (r.skipped ? 'skipped' : 'failed')) : x.status);
    return {
      key, planFdId: x.plan_fd_id, rowIndex: x.row_index,
      amountCents: x.amount_cents, summary: x.summary,
      status, oaFdId: (r && r.fdId) || x.oa_fd_id,
      error: r ? (r.ok ? null : ((r.bad && r.bad.length) ? '校验未过：' + r.bad.join(',') : (r.save ? JSON.stringify(r.save) : '失败'))) : x.error,
      verify: r ? r.verify : null,
      verifyStatus: x.verify_status || null,
      verifyTitle: x.verify_title || null,
    };
  });

  // 结果回写（只把 saved/failed 状态与 fdId 落库，幂等）
  const changed = items.filter(i => i.status !== 'pending' && (i.oaFdId || i.status === 'failed'));
  if (changed.length) {
    withWriteTx(db2 => {
      const up = db2.prepare("UPDATE v3_entrust_draft SET status=?, oa_fd_id=?, error=? WHERE batch_id=? AND plan_fd_id=? AND row_index=? AND status='pending'");
      for (const i of changed) up.run(i.status, i.oaFdId || null, i.error || null, batchId, i.planFdId, i.rowIndex);
    });
  }

  return {
    batchId, resultFile: results ? results.file : null,
    counts: {
      total: items.length,
      saved: items.filter(i => i.status === 'saved').length,
      failed: items.filter(i => i.status === 'failed').length,
      skipped: items.filter(i => i.status === 'skipped').length,
      pending: items.filter(i => i.status === 'pending').length,
      vanished: items.filter(i => i.status === 'vanished').length,
      verified: items.filter(i => i.verifyStatus === 'ok').length,
      verifyMismatch: items.filter(i => i.verifyStatus && i.verifyStatus !== 'ok').length,
    },
    items,
  };
}

// ---------------------------------------------------------------- 6) 草稿箱标题核对

/** 金额显示形态（标题里可能是 156,000 或 156,000.00 或 156000） */
function amountForms(cents) {
  const yuan = (cents / 100);
  const fixed = yuan.toFixed(2);
  const plain = String(Math.round(yuan));
  const comma = plain.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return [...new Set([fixed, comma, comma + '.00', String(yuan)])];
}

/**
 * 批量发起后回读草稿箱，按「单号 + 标题里的收款单位与金额」核对。
 * fill.js 的 ok 只是页面内自检通过，不等于 OA 真的存下了草稿；这里以列表页为准。
 * @returns {{checked:number, ok:number, mismatch:number, missing:number, items:Array}}
 */
async function verifyBatch({ params = {}, body = {} } = {}) {
  const batchId = params.id;
  if (!batchId) throw err('BAD_INPUT', '缺批次号');
  const cfg = load();
  const R = cfg.rules;

  const db0 = dbm.open(cfg, { write: false });
  let list, payeeOf;
  try {
    list = db0.prepare('SELECT * FROM v3_entrust_draft WHERE batch_id = ? ORDER BY id').all(batchId);
    payeeOf = new Map(db0.prepare('SELECT plan_fd_id,row_index,payee_name FROM v3_entrust_plan_row').all()
      .map(r => [`${r.plan_fd_id}#${r.row_index}`, r.payee_name || '']));
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!list.length) throw err('NOT_FOUND', `没有批次 ${batchId}`);

  const pages = Number.isInteger(body.pages) ? body.pages : 2;
  // 草稿单还没有单号（doc_no 为空），不能按单号前缀筛，否则永远匹配不上；
  // 这里取「我发起的」全量，用 fdId 精确比对。
  const docs = await fetchDocList('draft', pages, []);
  const byFd = new Map(docs.map(d => [d.fdId, d]));

  const at = now();
  const items = [];
  for (const x of list) {
    const found = x.oa_fd_id ? byFd.get(x.oa_fd_id) : null;
    let verifyStatus = 'missing';
    let note = '草稿箱里没找到（可能还在保存中，稍后再核对）';
    if (found) {
      const title = found.title || '';
      const amtOk = amountForms(x.amount_cents).some(a => title.includes(a));
      const payeeName = payeeOf.get(`${x.plan_fd_id}#${x.row_index}`) || '';
      const payeeOk = payeeName ? title.includes(payeeName) : true;
      verifyStatus = (amtOk && payeeOk) ? 'ok' : 'mismatch';
      note = verifyStatus === 'ok' ? '标题与金额核对一致'
        : `标题不符（金额${amtOk ? '对' : '不对'}、收款单位${payeeOk ? '对' : '不对'}）：${title}`;
    }
    items.push({ key: `${x.plan_fd_id}#${x.row_index}`, oaFdId: x.oa_fd_id, verifyStatus, note, title: found ? found.title : null });
  }

  withWriteTx(db => {
    const up = db.prepare('UPDATE v3_entrust_draft SET verify_status=?, verify_title=?, verify_at=? WHERE batch_id=? AND plan_fd_id=? AND row_index=?');
    for (const it of items) {
      const [planFdId, rowIndex] = [it.key.slice(0, it.key.lastIndexOf('#')), Number(it.key.slice(it.key.lastIndexOf('#') + 1))];
      up.run(it.verifyStatus, it.title || null, at, batchId, planFdId, rowIndex);
    }
    logOperation(db, { operationType: 'entrust.batch.verify', objectType: 'entrust_batch', objectId: batchId,
      before: null, after: { ok: items.filter(i => i.verifyStatus === 'ok').length, mismatch: items.filter(i => i.verifyStatus === 'mismatch').length, missing: items.filter(i => i.verifyStatus === 'missing').length, at } });
  });

  return {
    batchId, checkedAt: at, scanned: docs.length,
    ok: items.filter(i => i.verifyStatus === 'ok').length,
    mismatch: items.filter(i => i.verifyStatus === 'mismatch').length,
    missing: items.filter(i => i.verifyStatus === 'missing').length,
    items,
  };
}

module.exports = {
  refreshPlans, refreshHistPays, reconcileDrafts, planDocs, rows, planSource, createBatch, runBatch, batchDetail, verifyBatch,
  _fetchDocList: fetchDocList, _fetchRaw: fetchRaw, _fetchPlanList: fetchPlanList, _fetchPlanRaw: fetchPlanRaw,
  _bookOfOrgName: bookOfOrgName,
};
