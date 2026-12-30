'use strict';
/**
 * P7-#7  POST /api/vouchers/:id/rewrite —— 重新回写易税（多步：取消验收→取消提交→补算抵扣→重提→恢复验收）
 * 2026-12-15 新增 POST /api/v3/vouchers/rewrite-batch —— 批量重新回写（凭证列表勾选多张，逐张走同一条五步流程）
 *
 * 等价移植对象：legacy/v2_workbench2/backend/services/yishuiActionService.js#rewriteVoucher()。
 *
 * 分工（严格按任务书 P7 §3-#7）：
 *   - 协议与编排：**零改动**，直接复用 gateway/catalog.js 已注册的 `yishui:rewrite`（multiStep，步间 ≥4s，
 *     任一步失败自动补偿回写入前，补偿同样登记/节流/回读）。本文件不自己发任何 HTTP。
 *   - 业务推算：哪张票要写成哪个费用类型、哪个期间、哪个号——照搬 2.1 的顺序：
 *       ① 草稿分录里该票对应的借方成本科目（精确对应）
 *       ② 没有草稿对应时，凭证若只有唯一成本科目就用它
 *       ③ 多于一个成本科目 → 不猜，该票标记 failed 并给原因
 *     这套逻辑 3.0 已在 gateway/sources.js#yishuiWriteback 里实现（含 F-382 关联过时检测、F-378 历史号跳过），
 *     本文件只做"取 items → 逐票提交 rewrite"，不重新推导，避免出现第二套口径。
 *
 * 与 2.1 的刻意差异（均需审计确认，已记入报告）：
 *   1. 2.1 的 apply:false 是"推演 + 逐票打印步骤"；这里 apply:false 走网关 preview，返回网关将要发送的
 *      完整报文与校验结果，不自己拼一份"看起来像步骤"的假计划。
 *   2. 2.1 对每张票逐个 await rewriteVoucher，任一张失败会 throw 中断整批；这里逐票独立提交、汇总结果，
 *      一张失败不影响其它票（网关自身对多步失败已做补偿，不需要整批回滚）。
 *   3. 2.1 写完调 statusService.refreshPage 重算状态；这里在 apply 且至少一票 verified 时调
 *      localwrite/sync.recalc（阶段 A/B/C 已实现），失败只记 recalcError，不让已成功的易税写报错。
 *
 * 2026-12-15：返回的 items 必须带 ResultPanel 认识的字段（ready / stateText / title / summary）。
 *   之前只有 {label, action, invNo, result}，面板按 it.ready===true 判成败，undefined → 全部显示成"已阻断"，
 *   写成功的五步（真实已回读 12/18）也被标成阻断，与顶部告警（强制改回的留痕）并排出现"成功又阻断"的假象。
 */
const dbm = require('../repo/db');
const { createSources } = require('../gateway/sources');
const rt = require('../gateway/runtime');
const { cfg, err, withWriteTx, now, logOperation } = require('../localwrite/_core');
const { LOCKED: YS_LOCKED } = require('../gateway/builders/yishui');

const BATCH_MAX = 20;

function readDb() { return dbm.open(cfg()); }

/** 易税写结果 → 面板状态词 / 是否算通过（ResultPanel 读 it.ready===true 与 it.stateText） */
function stateTextOf(result) {
  if (result === 'verified') return '已回写';
  if (result === 'verified_rel') return '已核实对应关系';
  if (result === 'preview') return '预演通过';
  if (result === 'skipped') return '跳过';
  if (result === 'blocked') return '已阻断';
  return '失败';
}
function readyOf(result) { return result === 'verified' || result === 'verified_rel' || result === 'preview' || result === 'skipped'; }

/** 写后回读快照 → 一句人话（期间/号 · 费用类型 · 易税状态） */
function readbackText(rb) {
  if (!rb || typeof rb !== 'object') return '';
  const parts = [];
  if (rb.bookPeriod) parts.push(`期间/号 ${rb.bookPeriod} 第${rb.bookNo ?? '?'}号`);
  if (rb.costTypeName || rb.costType) {
    parts.push(`费用类型 ${rb.costType ?? ''}${rb.costTypeName ? ' ' + rb.costTypeName : ''}`.trim());
  }
  if (rb.operateStatus) parts.push(`易税状态 ${rb.operateStatus}`);
  return parts.join(' · ');
}

function recalcSafe(ids) {
  const list = (ids || []).filter(n => Number.isInteger(n) && n > 0);
  if (!list.length) return null;
  try {
    const sync = require('../localwrite/sync');
    const r = sync.recalc({ docIds: list, apply: true });
    return { docs: r.docs, changed: r.changed };
  } catch (e) { return { error: e.message }; }
}

/** 已认证/认证中/已转出（易税状态锁定）：易税侧改不了，重新回写不再阻断 —— 登记「已核实对应关系，按现有情况回写」 */
function isLockedYs(li) { return !!li && YS_LOCKED.includes(String(li.operate_status || '')); }
function lockedNote(li) {
  const name = li.cost_type_name || li.cost_type || '';
  return '已核实对应关系，发票已验收，按现有情况回写：易税状态 ' + li.operate_status
    + '，现值 ' + (li.book_period || '空') + ' 第' + (li.book_no == null || li.book_no === '' ? '?' : li.book_no) + '号'
    + (name ? ' · ' + name : '');
}
/** 把「已核实对应关系」写进数据库留痕（manual_decision + operation_log），仅本地、不连外部系统 */
function recordVerifiedRelation({ voucherId, invoiceId, invNo, ysInvoiceId, li, note, operator }) {
  const ts = now();
  const key = 'wbv|' + voucherId + '|' + invoiceId;
  return withWriteTx((db) => {
    const before = db.prepare('SELECT note, operator, decided_at FROM manual_decision WHERE dedupe_key=?').get(key) || null;
    const val = JSON.stringify({
      voucherId: Number(voucherId), invoiceId: Number(invoiceId), invoiceNo: invNo, ysInvoiceId: ysInvoiceId == null ? null : String(ysInvoiceId),
      ysStatus: String(li.operate_status || ''), ysPeriod: li.book_period || null, ysNo: li.book_no == null ? null : String(li.book_no).trim(),
      ysCostType: li.cost_type || null, ysCostName: li.cost_type_name || null,
    });
    db.prepare(`INSERT INTO manual_decision
        (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
      VALUES ('relation',?,'writeback_verified',?,?,?,?,'manual',?)
      ON CONFLICT(dedupe_key) DO UPDATE SET decision_value=excluded.decision_value, note=excluded.note, operator=excluded.operator, decided_at=excluded.decided_at`)
      .run(voucherId + ':' + invoiceId, val, note, operator, ts, key);
    logOperation(db, {
      operationType: 'voucher_writeback_verified', objectType: 'voucher', objectId: voucherId,
      before: before ? { note: before.note, at: before.decided_at } : null,
      after: { invoiceNo: invNo, ysStatus: String(li.operate_status || ''), ysPeriod: li.book_period || null, ysNo: li.book_no == null ? null : String(li.book_no).trim(), ysCostType: li.cost_type || null, note },
      operator,
    });
    return { key, at: ts, existed: !!before };
  });
}

async function rewrite({ params, body }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '凭证 id 非法');
  const b = body || {};
  const apply = b.apply === true;

  const dB = readDb();
  let v; let items; let blockers; let oaIds; let warnings = [];
  const lineInfo = new Map();
  try {
    v = dB.prepare('SELECT * FROM v3_ncc_voucher_active WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在或已消失（vanished）：${id}`);
    oaIds = dB.prepare('SELECT oa_id FROM v3_oa_voucher_relation_active WHERE voucher_id=?').all(id).map(x => x.oa_id);
    const S = createSources(dB, cfg());
    // onlyUnsubmitted:false —— 重新回写要覆盖"已提交但期间/号/费用类型不对"的行，不能只挑未提交的
    // 2026-12-14（用户第 2 条）：forceTarget:true —— 凭证号被 NCC 重排后，易税里记着旧号的行
    //   普通回写按 F-378 直接判"已回写，跳过"（payload 为空），这个入口点下去只会得到阻断。
    //   五步重写正是为了把旧号改成现号，所以这里放开 F-378 / 15 锁定两处短路，照常生成目标 payload。
    //   F-382（易税现值指向另一张现有凭证、且不在本凭证历史号里）默认仍阻断；
    //   2026-12-15：F-382 已按号段映射分流 —— 命中本凭证历史号（重排碰撞）在普通回写里是 noop 放行留痕，
    //   只有「既非现号也非本凭证历史号、而该号现属另一张凭证」才需要这里的人工确认：
    //   2026-12-14（用户第 3 条）：只有确认框里**明确勾选**"与本票无关、仅号变更"时传 confirmRelink，
    //   才放开 F-382 —— 12/9 就是这情形：易税记 12/10，而 12/10 是另一张凭证（付示例客户H人工费），
    //   本票的单据/发票/金额全对 12/9，旧号只是被 10 号占了。不能替用户猜，所以做成一档显式确认。
    //   2026-12-15 实测 12 期 36 号（易税 12/15 属第 15 号凭证、本凭证历史号只有 36）：就是需要这档确认的形态。
    const w = S.yishuiWriteback(id, { onlyUnsubmitted: false, withAccept: true, forceTarget: true, ignoreOwnerClash: b.confirmRelink === true });
    blockers = (w.blockers || []).slice();
    items = (w.items || []);
    warnings = (w.warnings || []).slice();
    // 每张关联票在易税的最新一行状态（只读本地缓存）：认证态(18/19/20/25)不能再让易税改「取消验收→重提」。
    // 按发票 id 建索引：F-382 等 preBlocker 的条目 payload 为 null，但 invoiceId / local 仍可定位到票。
    const qLine = dB.prepare('SELECT inv_no, source_invoice_id, operate_status, book_period, book_no, cost_type, cost_type_name FROM yishui_invoice_line WHERE inv_no=? ORDER BY id DESC LIMIT 1');
    for (const it of items) {
      let no = it.payload && it.payload.invNo;
      if (!no && it.invoiceId != null) {
        const inv = dB.prepare('SELECT invoice_no FROM invoice WHERE id=?').get(it.invoiceId);
        no = inv && inv.invoice_no;
      }
      if (!no) continue;
      const l = qLine.get(String(no));
      if (l && it.invoiceId != null) lineInfo.set(String(it.invoiceId), l);
      if (l) lineInfo.set('no:' + no, l);
    }
  } finally { dB.close(); }

  const want = Array.isArray(b.invoices) && b.invoices.length ? new Set(b.invoices.map(String)) : null;
  const picked = want ? items.filter(x => want.has(String(x.payload && x.payload.invNo))) : items;

  const out = {
    ok: true, apply, version: 'p7-rewrite-v1', action: 'rewrite-yishui', voucherId: id,
    voucher: `${v.fiscal_year || ''}年${v.period}期第${v.voucher_no}号`,
    target: { bookPeriod: `${v.fiscal_year}-${String(v.period).padStart(2, '0')}`, bookNo: String(v.voucher_no) },
    blockers, warnings, items: [], summary: { total: 0, verified: 0, skipped: 0, blocked: 0, failed: 0 },
  };

  if (blockers.length && !picked.length) { out.ok = false; out.message = blockers.join('；'); return out; }
  if (!picked.length) { out.ok = false; out.message = '本凭证没有可处理的易税明细行（无关联发票 / 已全部处于目标状态）'; return out; }

  let anyVerified = false;
  for (const it of picked) {
    const invNo = (it.payload && it.payload.invNo) || null;
    const row = {
      label: it.label, action: it.action, invNo,
      title: it.label || invNo || '易税明细行', code: invNo || undefined,
      ready: false, stateText: '', summary: '', result: null,
    };
    out.summary.total++;
    // 2026-12-17（用户）：发票已认证/已验收后易税侧不能再退验收重提 —— 照旧阻断没有意义。
    //   改为「已核实对应关系，发票已验收，按现有情况回写」：只在数据库登记核实结论与易税现值，不写易税。
    //   放在 payload 判空之前：F-382 默认阻断时 payload 为 null，同样直接走已核实登记（不再照旧阻断）。
    const ysNow = it.invoiceId != null ? lineInfo.get(String(it.invoiceId)) : null;
    if (isLockedYs(ysNow)) {
      const invNoL = (it.payload && it.payload.invNo) || ysNow.inv_no || invNo || null;
      if (row.invNo == null) { row.invNo = invNoL; row.code = invNoL || undefined; }
      const note = lockedNote(ysNow);
      try {
        if (!apply) {
          row.result = 'preview'; row.summary = '预演：将登记「' + note + '」（不改易税）';
          out.summary.skipped++;
        } else {
          if (it.invoiceId == null) throw new Error('缺少关联发票 id，无法登记已核实对应关系');
          const rec = recordVerifiedRelation({ voucherId: id, invoiceId: it.invoiceId, invNo: invNoL, ysInvoiceId: (it.payload && it.payload.ysInvoiceId) || ysNow.source_invoice_id, li: ysNow, note, operator: b.operator || 'web' });
          row.result = 'verified_rel'; row.summary = note + (rec.existed ? '（更新已核实记录）' : '（已登记已核实对应关系）');
          out.summary.verified++; anyVerified = true;
        }
      } catch (e) {
        row.result = 'error'; row.reason = e.message; row.code = e.code || row.code || 'INTERNAL';
        row.summary = e.message; out.summary.failed++;
      }
      row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
    }
    if (!it.payload) {
      /**
       * 2026-12-14（用户第 6 条）：区分「本来就不需要写」和「被阻断」。
       * sources 回写判定里 payload:null 有两种语义：noop（易税已在本凭证现号，无需重复写）
       * 与 preBlockers（真阻断）。原来一律记 blocked，于是回写成功后复点会看到「缺 payload / 阻断」，
       * 让人以为还有问题。noop 且无阻断原因 → 记 skipped + 原文案。
       */
      const pre = (it.preBlockers || []).join('；');
      if (it.noop === true && !pre) {
        row.result = 'skipped'; row.summary = it.note || '无需回写（已是目标状态）';
        out.summary.skipped++; row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
      }
      row.result = 'blocked'; row.summary = pre || '缺 payload';
      out.summary.blocked++; row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
    }
    if (it.action === 'accept') {
      // 2026-12-15（用户第 4 条）：易税已是本凭证现号但停在 10（已提交待验收）→ 只补一步验收（10→15）。
      //   withAccept:true 时 sources 在「已到位」分支生成此条；网关写前回读状态=10 才发，其余如实阻断。
      const ap = it.payload;
      const pre = (it.preBlockers || []).join('；');
      if (!ap || pre) {
        row.result = 'blocked'; row.summary = pre || '缺 payload';
        out.summary.blocked++; row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
      }
      try {
        if (!apply) {
          const pv = rt.preview('yishui', 'accept', ap);
          row.result = 'preview'; row.preview = { status: pv.status, blockers: pv.checks && pv.checks.blockers, request: pv.request };
          const pbs = (pv.checks && pv.checks.blockers) || [];
          row.summary = pbs.length ? '预演阻断：' + pbs.join('；') : '预演通过（易税已是目标号，将补验收 10→15）';
          out.summary.skipped++;
        } else {
          const r = await rt.submit('yishui', 'accept', ap, { objectType: 'yishui_line', objectId: String(ap.ysInvoiceId) });
          row.result = r.status; row.outboxId = r.outboxId; row.steps = r.steps || null; row.reason = r.reason || null;
          if (r.status === 'verified') {
            row.summary = r.noop
              ? '易税已是已验收（15），无需再验收'
              : '易税已是目标期间/号，但停在已提交待验收（10）→ 已补验收（15）';
            out.summary.verified++; anyVerified = true;
          } else if (r.status === 'blocked') {
            row.summary = r.reason || '网关写前检查阻断'; out.summary.blocked++;
          } else {
            row.summary = r.reason || '验收失败'; out.summary.failed++;
          }
        }
      } catch (e) {
        row.result = 'error'; row.reason = e.message; row.code = e.code || row.code || 'INTERNAL';
        row.summary = e.message; out.summary.failed++;
      }
      row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
    }
    if (it.action !== 'bookKeep') {
      // sources 里 action!=='bookKeep' 的是"先算抵扣"或"无需回写"的提示项，不在这里发
      row.result = 'skipped'; row.summary = it.label || '无需回写';
      out.summary.skipped++; row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
    }
    const payload = {
      invNo: it.payload.invNo, ysInvoiceId: it.payload.ysInvoiceId, proId: it.payload.proId,
      invType: it.payload.invType, taxCents: it.payload.taxCents,
      costType: it.payload.costType, bookPeriod: it.payload.bookPeriod, bookNo: it.payload.bookNo,
    };
    if (it.preBlockers && it.preBlockers.length) {
      row.result = 'blocked'; row.summary = it.preBlockers.join('；');
      out.summary.blocked++; row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result); out.items.push(row); continue;
    }
    try {
      if (!apply) {
        const pv = rt.preview('yishui', 'rewrite', payload);
        row.result = 'preview'; row.preview = { status: pv.status, blockers: pv.checks && pv.checks.blockers, request: pv.request, verifyPlan: pv.verifyPlan };
        const pbs = (pv.checks && pv.checks.blockers) || [];
        row.summary = pbs.length ? '预演阻断：' + pbs.join('；') : '预演通过（未写入易税）';
        out.summary.skipped++;
      } else {
        const r = await rt.submit('yishui', 'rewrite', payload, { objectType: 'yishui_line', objectId: String(payload.ysInvoiceId) });
        row.result = r.status; row.outboxId = r.outboxId; row.steps = r.steps || null; row.reason = r.reason || null;
        row.compensation = r.compensation || null; row.idempotent = !!r.idempotent;
        if (r.status === 'verified') {
          const rb = r.verify && r.verify.readback;
          const doneSteps = Array.isArray(r.steps) ? r.steps.filter(s => s.status === 'verified').length : 0;
          row.summary = (r.idempotent ? '此前已写成功（幂等返回，本次未重复写）' : '易税回读：' + (readbackText(rb) || '已通过写后校验'))
            + (doneSteps ? `（${doneSteps} 步完成）` : '');
          out.summary.verified++; anyVerified = true;
        } else if (r.status === 'blocked') {
          row.summary = r.reason || '网关写前检查阻断';
          out.summary.blocked++;
        } else {
          const steps = Array.isArray(r.steps) ? r.steps : [];
          const bad = steps.filter(s => s.status !== 'verified' && s.status !== 'skipped').pop();
          const parts = [];
          if (bad) parts.push(`第 ${steps.indexOf(bad) + 1} 步「${bad.label || '步骤'}」${bad.status === 'write_unknown' ? '结果未知（须回读确认）' : '失败'}${bad.reason ? '：' + bad.reason : ''}`);
          if (r.compensation) parts.push(r.compensation === 'compensated' ? '已自动补偿回写入前状态' : (r.compensation === 'failed' ? '补偿失败，须人工恢复' : '补偿状态：' + r.compensation));
          if (r.reason && (!bad || !String(r.reason).includes(bad.reason || ''))) parts.push(r.reason);
          row.summary = parts.join('；') || '写入失败（原因未返回）';
          out.summary.failed++;
        }
      }
    } catch (e) {
      row.result = 'error'; row.reason = e.message; row.code = e.code || row.code || 'INTERNAL';
      row.summary = e.message; out.summary.failed++;
    }
    row.stateText = stateTextOf(row.result); row.ready = readyOf(row.result);
    out.items.push(row);
  }

  const cnt = [];
  if (out.summary.verified) cnt.push(`已回写 ${out.summary.verified}`);
  if (out.summary.blocked) cnt.push(`阻断 ${out.summary.blocked}`);
  if (out.summary.failed) cnt.push(`失败 ${out.summary.failed}`);
  if (out.summary.skipped) cnt.push(`跳过 ${out.summary.skipped}`);
  out.message = `${out.voucher}（易税明细 ${out.summary.total} 条）：${cnt.join('，') || '无变化'}`;

  if (apply && anyVerified && oaIds.length) out.recalc = recalcSafe(oaIds);
  if (out.summary.failed) out.ok = out.summary.verified > 0;
  return out;
}

/**
 * 批量重新回写（2026-12-15）：一次请求对多张凭证逐张调 rewrite（同一套五步/补偿/校验），
 * 一张失败或阻断不影响其它张。结果合并成一个 ResultPanel：items 每条标题带凭证号前缀。
 * 上限 BATCH_MAX 张（每张约 20 秒，串行提交；受易税写间隔 ≥4s 与 object_lock 约束，不能并行）。
 */
async function rewriteBatch({ body, _deps }) {
  const b = body || {};
  const runOne = (_deps && typeof _deps.rewrite === 'function') ? _deps.rewrite : rewrite;
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw err('PARAM_INVALID', 'ids 必须是非空凭证 id 列表');
  if (ids.length > BATCH_MAX) throw err('PARAM_INVALID', `一次最多 ${BATCH_MAX} 张凭证（每张约 20 秒，请分批提交）`);

  const out = {
    ok: true, apply: b.apply === true, version: 'p7-rewrite-batch-v1', action: 'rewrite-yishui-batch', ids,
    summary: { vouchers: ids.length, total: 0, verified: 0, skipped: 0, blocked: 0, failed: 0 },
    blockers: [], warnings: [], items: [],
  };
  const merge = (r, it) => {
    const row = { ...it };
    if (row.title && r.voucher && !String(row.title).startsWith(r.voucher + '：')) row.title = `${r.voucher}：${row.title}`;
    out.items.push(row);
  };
  for (const id of ids) {
    try {
      const r = await runOne({ params: { id: String(id) }, body: b });
      out.blockers.push(...(r.blockers || []));
      out.warnings.push(...(r.warnings || []));
      if (Array.isArray(r.items) && r.items.length) {
        for (const it of r.items) merge(r, it);
        for (const k of ['total', 'verified', 'skipped', 'blocked', 'failed']) out.summary[k] += Number(r.summary && r.summary[k]) || 0;
      } else {
        const skipped = !(r.blockers && r.blockers.length);
        const state = r.apply === false ? 'preview' : (skipped ? 'skipped' : 'blocked');
        out.items.push({
          title: r.voucher || `凭证 ${id}`, code: String(id), ready: readyOf(state), stateText: stateTextOf(state),
          summary: r.message || (r.blockers && r.blockers.join('；')) || (skipped ? '无需重新回写' : '未能处理'),
        });
        out.summary.total++;
        if (skipped) out.summary.skipped++; else out.summary.blocked++;
      }
    } catch (e) {
      const notFound = e && e.code === 'NOT_FOUND';
      out.items.push({
        title: `凭证 ${id}`, code: String(id), ready: false,
        stateText: notFound ? '已阻断' : '失败', summary: (e && e.message) || String(e),
      });
      out.summary.total++;
      if (notFound) out.summary.blocked++; else out.summary.failed++;
    }
  }
  out.ok = out.summary.failed === 0;
  out.message = `批量重新回写 ${ids.length} 张凭证（易税明细 ${out.summary.total} 条）：已回写 ${out.summary.verified} 条、阻断 ${out.summary.blocked} 条、失败 ${out.summary.failed} 条、跳过 ${out.summary.skipped} 条`;
  return out;
}

module.exports = { rewrite, rewriteBatch, _internal: { stateTextOf, readyOf, readbackText, BATCH_MAX, isLockedYs, lockedNote } };
