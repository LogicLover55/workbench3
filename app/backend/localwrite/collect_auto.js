'use strict';
/**
 * 同步后自动采集（2026-12-08 用户口径）
 *
 * 用户原话：「OA 流程批完、抓到对应发票后，直接在易税中进行采集、计算抵扣额，提交是下一步」
 * —— 意思是：票进易税池以后，"采集到项目"和"算抵扣额"这两步都不该等人点，只有最后的
 * bookKeep（提交/回写凭证期间号）留给人确认。
 *
 * 本模块只做「采集」，deduction 交给 deduction_auto（两步串在 syncDaily 里，先采集后算）。
 *
 * 候选：invoice.collection_status <> 'collected'
 *       且挂在一张 business_scope='in_scope' 的 OA 单据上（范围外单据的票不碰）
 *
 * 每张票的处理：
 *   ① 核对本地唯一票面、OA 项目、上传指定项目和 books.json 白名单，归属不明则跳过并记原因
 *   ② 只读查易税（listinfo / goodsList，按票号），核对目标项目和源行，查不到或有歧义则跳过
 *   ③ 目标项目已经采集过 → 只回写本地 collection_status，不重复采集
 *   ④ 经网关 yishui:collect 提交（写前回读、写后回读、节流都在网关里）
 *
 * 回写：verified 后置 invoice.collection_status='collected'、yishui_id=ysInvoiceId。
 * 明细行不在这里造：采集后由下一轮同步（runYishui）把行抓回来，deduction 自然接上。
 */

const dbm = require('../repo/db');
const { withWriteTx, logOperation, now, cfg } = require('./_core');
const rt = require('../gateway/runtime');

const VERSION = 'collect-auto-v1';
const DEFAULT_LIMIT = 20;
const { yishuiStatuses } = require('../domain/rules/labels');

/** 白名单：project 键 → 易税项目（proId/deptId） */
function bookMap(c) {
  const list = (c.books && c.books.books) || [];
  const m = new Map();
  for (const b of list) {
    if (!b || !b.inScope || !b.yishui || !b.yishui.proId) continue;
    m.set(String(b.key), { proId: String(b.yishui.proId), deptId: b.yishui.deptId ? String(b.yishui.deptId) : null, proName: b.yishui.proName || null });
  }
  return m;
}

// 两个入口共用同一组身份检查。先看全部关联，避免先筛业务范围掩盖同票跨项目。
// 同号检查覆盖本轮 LIMIT 以外、未关联或已采集的其他票面。
const CANDIDATE_SELECT = `SELECT i.id, i.invoice_no AS invNo, i.invoice_type AS invType,
      i.collection_status AS collectionStatus, i.tax_cents AS taxCents, i.total_cents AS totalCents,
      CASE WHEN COUNT(DISTINCT IFNULL(d.project, '')) = 1 THEN MIN(d.project) END AS project,
      MIN(d.doc_no) AS docNo, COUNT(r.invoice_id) AS linkCount,
      MAX(d.business_scope = ?) AS hasInScope,
      EXISTS (SELECT 1 FROM invoice other WHERE other.invoice_no = i.invoice_no AND other.id <> i.id) AS duplicateNo
    FROM invoice i
    LEFT JOIN oa_invoice_relation r ON r.invoice_id = i.id
    LEFT JOIN oa_document d ON d.id = r.oa_id`;

/**
 * 直通候选：只处理指定票号（上传链专用）。
 *
 * 与 candidates() 的区别：不要求「挂着 in_scope 单据」——上传那一刻票可能刚建、
 * 单据关系甚至还没确认，用 OA 关联当入口会把刚上传的票全筛掉。
 * 项目归属由调用方给定（单据 project / 凭证 book → books.json#yishui.proId），已有 OA 关联时须一致。
 */
function byNos(db, invNos, scope) {
  const nos = [...new Set((invNos || []).map(String).filter(Boolean))];
  if (!nos.length) return [];
  const ph = nos.map(() => '?').join(',');
  return db.prepare(`${CANDIDATE_SELECT} WHERE i.invoice_no IN (${ph}) GROUP BY i.id`).all(scope, ...nos);
}

/** books.json#yishui.proId → { proId, deptId, proName }（给直通模式补 deptId，不猜项目） */
function bmByProId(books, proId) {
  if (!proId) return null;
  const matches = [...books.values()].filter(v => v.proId === String(proId));
  return matches.length === 1 ? matches[0] : null;
}

/** 候选票（按 id 升序，先处理老的） */
function candidates(db, limit, scope = cfg().rules.status.inScopeCode) {
  return db.prepare(`${CANDIDATE_SELECT}
   WHERE IFNULL(i.collection_status,'') <> 'collected'${require('./upload_tasks').excludePending(db, 'i.invoice_no')}
   GROUP BY i.id
   HAVING hasInScope
   ORDER BY i.id
   LIMIT ?`).all(scope, limit);
}

function resolveProject(cand, books, direct, opt) {
  if (cand.id == null) return { reason: '本地没有对应票面，请核对上传结果后重试' };
  if (opt.invoiceId != null && opt.invoiceId !== cand.id) return { reason: '原票面已变化，请核对' };
  if (!String(cand.invNo ?? '').trim()) return { reason: '本地票号为空，请核对票面' };
  if (cand.duplicateNo) return { reason: '本地同号存在多张票面，请核对票种和项目' };
  if (cand.linkCount && !cand.hasInScope) return { reason: '关联单据不在业务范围内，请核对项目' };
  if (cand.linkCount && !cand.project) return { reason: '关联单据的项目缺失或不一致，请核对' };
  const linked = books.get(String(cand.project || ''));
  const bm = bmByProId(books, direct ? opt.proId : linked?.proId);
  if (!bm) return { reason: '目标项目缺失或无法在易税白名单（books.json）中唯一匹配' };
  if (cand.project && linked !== bm) return { reason: '关联单据项目与上传目标不符，请核对' };
  if (direct && opt.deptId != null && String(opt.deptId) !== bm.deptId) {
    return { reason: '上传部门与目标项目的白名单配置不符，请核对' };
  }
  return { bm };
}

/** listinfo 与 goodsList 都可能一票多行。只接受目标项目唯一源行，或唯一尚未归项目的已保存行。 */
async function probe(invNo, proId, codes, collected) {
  const { rowsByInvoiceNo, lookupByInvoiceNo } = require('../gateway/adapters/yishui_real');
  let rows = await rowsByInvoiceNo(invNo);
  if (!rows.length) {
    // 刚保存的票可能尚未进入待提交池。发票库没有精确命中时可能返回模糊匹配行。
    const lookup = await lookupByInvoiceNo(invNo);
    rows = (lookup?.rows || []).map(g => ({
      invNo: g.invoiceNumber, ysInvoiceId: g.invoiceId, operateStatus: g.operateStatus,
      proId: g.proId, invoiceProjectId: g.invoiceProjectId,
    }));
  }
  if (!rows.length) return null;
  const byId = new Map();
  for (const row of rows) {
    if (String(row.invNo ?? '') !== String(invNo)) continue;
    const id = String(row.ysInvoiceId ?? '').trim();
    const pid = String(row.proId ?? row.invoiceProjectId ?? '').trim();
    if (row.invoiceProjectId != null && String(row.invoiceProjectId).trim() !== pid) {
      return { reason: '易税项目字段互相冲突，需核对' };
    }
    const item = { ysInvoiceId: id, proId: pid === '-1' ? '' : pid, operateStatus: String(row.operateStatus ?? '') };
    const prev = byId.get(id);
    if (prev && (prev.proId !== item.proId || prev.operateStatus !== item.operateStatus)) {
      return { reason: '易税同一源行的项目或状态冲突，需核对' };
    }
    byId.set(id, item);
  }
  if (!byId.size) return { reason: '易税未返回票号完全一致的记录，需核对' };
  const exact = [...byId.values()];
  const target = exact.filter(r => r.proId === String(proId));
  const candidates = target.length ? target : exact;
  if (candidates.length !== 1) return { reason: '易税同号存在多个候选源行，需核对' };
  const row = candidates[0];
  const saved = codes?.[row.operateStatus]?.stage === 'saved';
  if (!target.length && (row.proId || !saved)) return { reason: '易税票据归属与目标项目不符或无法确认，需核对' };
  if (!saved && !collected.includes(row.operateStatus)) return { reason: '易税票据状态不支持自动采集，需核对' };
  return row;
}

async function run(opt = {}) {
  const c = cfg();
  const conf = (c.rules && c.rules.status && c.rules.status.deduction) || {};
  const limit = Math.min(100, Math.max(1, Number(opt.limit) || DEFAULT_LIMIT));
  const out = { version: VERSION, enabled: false, candidates: 0, tried: 0, verified: 0, skipped: 0, failed: 0, items: [], note: null };

  if (conf.autoCollectOnSync === false) { out.note = '规则已关闭（status.json#deduction.autoCollectOnSync=false）'; return out; }

  const books = bookMap(c);
  const scope = c.rules.status.inScopeCode;
  const direct = Array.isArray(opt.invNos) && opt.invNos.length > 0;
  const dB = dbm.open(c);
  let cands;
  try {
    if (direct) {
      cands = byNos(dB, opt.invNos, scope);
      // 缺票面也须逐票报告，不能仅凭票号提交或回写。
      const found = new Set(cands.map(x => String(x.invNo)));
      for (const n of [...new Set(opt.invNos.map(String))]) {
        if (!found.has(n)) cands.push({ id: null, invNo: n, invType: null, project: null, docNo: null });
      }
    } else {
      cands = candidates(dB, limit, scope);
    }
  } finally { try { dB.close(); } catch (e) { /* ignore */ } }
  out.candidates = cands.length;
  if (!cands.length) { out.note = '没有待采集的票'; return out; }

  if (!opt.dryRun) {
    try { rt.ensureLocal && rt.ensureLocal(c); } catch (e) { out.note = `网关不可用：${e.message}`; return out; }
    if (!rt.isLive()) { out.note = '外部写未开启（externalWrite 非 live/enabled），不代采集'; return out; }
    out.enabled = true;
  }

  const collected = yishuiStatuses('collected', c.rules);
  for (const cand of cands) {
    const skip = reason => {
      out.skipped++;
      out.items.push({ invNo: cand.invNo, result: 'skipped', reason });
    };
    const { bm, reason } = resolveProject(cand, books, direct, opt);
    if (reason) { skip(reason); continue; }

    let row;
    try { row = await probe(cand.invNo, bm.proId, c.rules.yishuiStatus.codes, collected); } catch (e) {
      out.failed++; out.items.push({ invNo: cand.invNo, result: 'probe-failed', reason: String(e.message).slice(0, 160) }); continue;
    }
    if (!row) { out.skipped++; out.items.push({ invNo: cand.invNo, result: 'not-in-pool', reason: '易税查不到这张票（还没入池/OCR 未完成），下轮再试' }); continue; }
    if (row.reason) { skip(row.reason); continue; }
    if (!row.ysInvoiceId) { out.skipped++; out.items.push({ invNo: cand.invNo, result: 'no-ys-id', reason: '易税返回缺票据 ID，不猜' }); continue; }

    // 已采集：只补齐本地标记
    if (collected.includes(String(row.operateStatus))) {
      // 2026-12-09 修：dry-run 只报不写。此前 dry-run 也会走 writeBack，
      // 预演一次就把票标成 collected 并写 yishui_id，与 dryRun 契约相反
      // （实测：797 单预演即被误标为已采集）。dry-run 一律不落库。
      if (opt.dryRun) {
        out.skipped++;
        out.items.push({ invNo: cand.invNo, result: 'already-collected', operateStatus: row.operateStatus, dryRun: true });
        continue;
      }
      writeBack(cand, row.ysInvoiceId, opt.operator || 'sync');
      out.skipped++;
      out.items.push({ invNo: cand.invNo, result: 'already-collected', operateStatus: row.operateStatus });
      continue;
    }

    if (!bm.deptId) { skip('目标项目缺少易税部门配置，请核对 books.json'); continue; }
    if (opt.dryRun) { out.skipped++; out.items.push({ invNo: cand.invNo, result: 'would-collect', proId: bm.proId }); continue; }

    out.tried++;
    let r;
    try {
      r = await rt.submit('yishui', 'collect', {
        invNo: cand.invNo, ysInvoiceId: String(row.ysInvoiceId), proId: bm.proId, deptId: bm.deptId,
      }, { objectType: 'yishui_line', objectId: String(row.ysInvoiceId), itemKey: `collect:${cand.id}` });
    } catch (e) {
      out.failed++;
      out.items.push({ invNo: cand.invNo, result: 'error', code: e.code || null, reason: String(e.message).slice(0, 160) });
      if (['LEASE_BUSY', 'LIVE_DISABLED', 'EXTERNAL_DENIED'].includes(e.code)) {
        out.tried--;   // 网关自身拒绝 = 一张都没真提交，回退计数（tried 也是审计写不写的门槛）
        out.note = `本轮中止：${e.message}`;
        break;
      }
      continue;
    }
    const st = r && r.status;
    // 幂等命中也可能是在途或结果未知。只有网关明确确认成功才回写。
    if (st === 'verified' || st === 'noop') {
      writeBack(cand, row.ysInvoiceId, opt.operator || 'sync');
      out.verified++;
      out.items.push({ invNo: cand.invNo, result: 'collected', proId: bm.proId, proName: bm.proName, outboxId: r.outboxId || null });
      continue;
    }
    out.failed++;
    out.items.push({ invNo: cand.invNo, result: st || 'unknown', reason: r && r.reason || null, outboxId: r && r.outboxId || null });
  }

  out.items = out.items.slice(0, 50);
  out.note = out.note || (out.tried
    ? `本轮采集 ${out.tried} 张：成功 ${out.verified} 张，跳过 ${out.skipped} 张，失败 ${out.failed} 张`
    : `未提交（跳过 ${out.skipped} 张，失败 ${out.failed} 张），请查看逐票结果`);

  // 审计只在真正向易税提交过（tried > 0）时写：dry-run 与「无候选/网关不可用」不算一轮动作，
  // 不该在库里留痕——否则每轮同步都会写一条 object_id=0 的空审计，把真正的动作埋掉。
  if (out.tried > 0) {
    try {
      withWriteTx(db => logOperation(db, {
        operationType: 'yishui_collect_auto', objectType: 'invoice', objectId: String(out.tried),
        after: { ...out, items: out.items.slice(0, 20) }, operator: opt.operator || 'sync',
      }));
    } catch (e) { /* 审计失败不掩盖业务结果 */ }
  }

  return out;
}

function writeBack(cand, ysInvoiceId, operator) {
  return withWriteTx(db => {
    const ts = now();
    db.prepare(`UPDATE invoice SET collection_status='collected', yishui_id=?, updated_at=?
      WHERE id=? AND invoice_no=? AND IFNULL(collection_status,'')<>'collected'`)
      .run(String(ysInvoiceId), ts, cand.id, String(cand.invNo));
  });
}

/** 手动补跑（POST /api/v3/invoices/collect-run，默认 dry-run） */
async function routeRun({ body } = {}) {
  const b = body || {};
  return run({ limit: Number(b.limit) || undefined, dryRun: b.apply !== true, operator: b.operator || 'web' });
}

module.exports = { run, candidates, routeRun, VERSION };
