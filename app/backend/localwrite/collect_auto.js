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
 *   ① 只读查易税（listinfo，按票号）拿 ysInvoiceId 与当前 operateStatus
 *      —— 查不到 = 票还没进易税池（附件还没 OCR 完/没上传），跳过，不猜 ID
 *   ② 已经采集过（proId 非空且 op ∈ 05/10/15/20）→ 只回写本地 collection_status，不重复采集
 *   ③ 项目归属只由「OA 单据的 project 字段」决定，再经 books.json 白名单取 proId/deptId；
 *      白名单里没有该项目 → 跳过并记原因。**绝不按票面销方或标题猜项目**（串项是历史事故）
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
const COLLECTED = ['05', '10', '15', '18', '20', '25'];   // 与 catalog.js#COLLECTED 同口径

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

/**
 * 直通候选：只处理指定票号（上传链专用）。
 *
 * 与 candidates() 的区别：不要求「挂着 in_scope 单据」——上传那一刻票可能刚建、
 * 单据关系甚至还没确认，用 OA 关联当入口会把刚上传的票全筛掉。
 * 项目归属由调用方给定（单据 project / 凭证 book → books.json#yishui.proId），这里只取票面。
 */
function byNos(db, invNos) {
  const nos = [...new Set((invNos || []).map(String).filter(Boolean))];
  if (!nos.length) return [];
  const ph = nos.map(() => '?').join(',');
  return db.prepare(`SELECT i.id, i.invoice_no AS invNo, i.invoice_type AS invType,
      i.collection_status AS collectionStatus, i.tax_cents AS taxCents, i.total_cents AS totalCents,
      NULL AS project, NULL AS docNo
    FROM invoice i WHERE i.invoice_no IN (${ph})`).all(...nos);
}

/** books.json#yishui.proId → { proId, deptId, proName }（给直通模式补 deptId，不猜项目） */
function bmByProId(books, proId) {
  const pid = String(proId);
  for (const [, v] of books) if (v.proId === pid) return v;
  return { proId: pid, deptId: null, proName: null };
}

/** 候选票（按 id 升序，先处理老的） */
function candidates(db, limit) {
  return db.prepare(`SELECT i.id, i.invoice_no AS invNo, i.invoice_type AS invType, i.collection_status AS collectionStatus,
      i.tax_cents AS taxCents, i.total_cents AS totalCents, d.project AS project, d.doc_no AS docNo
    FROM invoice i
    JOIN oa_invoice_relation r ON r.invoice_id = i.id
    JOIN oa_document d ON d.id = r.oa_id AND d.business_scope = 'in_scope'
   WHERE IFNULL(i.collection_status,'') <> 'collected'
   GROUP BY i.id
   ORDER BY i.id
   LIMIT ?`).all(limit);
}

/** 只读查易税：这张票在池里吗？在哪个项目？什么状态？ */
async function probe(invNo) {
  const { rowsByInvoiceNo, lookupByInvoiceNo } = require('../gateway/adapters/yishui_real');
  const rows = await rowsByInvoiceNo(invNo);
  if (rows.length) {
    // 同票可能多行（不同项目），优先取还没采集的那行（proId 为空或 01）
    const uncollected = rows.find(r => !COLLECTED.includes(String(r.operateStatus)));
    return uncollected || rows[0];
  }
  // 兜底（2026-12-08 实测）：rowsByInvoiceNo 查的是 invoice4submit（待提交池），
  // 刚上传保存、还没采集的票根本不在那个池里 → 不兜底就永远 not-in-pool、采集链空转。
  // goodsList（易税发票库）能查到它的 invoiceId 与 operateStatus，正是 collect 要的 Ids。
  const lk = await lookupByInvoiceNo(invNo);
  const g = (lk && lk.rows && lk.rows.length) ? lk.rows[0] : null;
  if (!g) return null;
  const c = v => (v == null || v === '' ? null : Math.round(Number(v) * 100));
  const pid = Number(g.invoiceProjectId);
  return {
    ysInvoiceId: g.invoiceId != null ? String(g.invoiceId) : null,
    invNo: String(g.invoiceNumber || invNo),
    proId: Number.isFinite(pid) && pid > 0 ? String(pid) : null,   // -1 = 易税侧未归项目
    proName: null,
    keepNo: null,
    operateStatus: g.operateStatus == null ? null : String(g.operateStatus),
    bookPeriod: null, bookNo: null, costType: null, costTypeName: null,
    deductionCents: c(g.deductible),
    totalCents: c(g.totalAmountTax),
    taxCents: c(g.totalTax),
    noTaxCents: c(g.totalAmount),
    billingDate: g.billingDate || null,
    seller: g.salesTaxName || null,
    invType: g.invoiceType == null ? null : String(g.invoiceType),
    acceptor: null, acceptDate: null,
    source: 'goodsList',
  };
}

async function run(opt = {}) {
  const c = cfg();
  const conf = (c.rules && c.rules.status && c.rules.status.deduction) || {};
  const limit = Math.min(100, Math.max(1, Number(opt.limit) || DEFAULT_LIMIT));
  const out = { version: VERSION, enabled: false, candidates: 0, tried: 0, verified: 0, skipped: 0, failed: 0, items: [], note: null };

  if (conf.autoCollectOnSync === false) { out.note = '规则已关闭（status.json#deduction.autoCollectOnSync=false）'; return out; }

  const books = bookMap(c);
  const direct = Array.isArray(opt.invNos) && opt.invNos.length > 0;
  const dB = dbm.open(c);
  let cands;
  try {
    if (direct) {
      cands = byNos(dB, opt.invNos);
      // 本地还没有发票行（理论上上传刚 upsert 过，兜底）：照样按票号去做，回写按 invoice_no 命中
      const found = new Set(cands.map(x => String(x.invNo)));
      for (const n of [...new Set(opt.invNos.map(String))]) {
        if (!found.has(n)) cands.push({ id: null, invNo: n, invType: null, project: null, docNo: null });
      }
    } else {
      cands = candidates(dB, limit);
    }
  } finally { try { dB.close(); } catch (e) { /* ignore */ } }
  out.candidates = cands.length;
  if (!cands.length) { out.note = '没有待采集的票'; return out; }

  if (!opt.dryRun) {
    try { rt.ensureLocal && rt.ensureLocal(c); } catch (e) { out.note = `网关不可用：${e.message}`; return out; }
    if (!rt.isLive()) { out.note = '外部写未开启（externalWrite 非 live/enabled），不代采集'; return out; }
    out.enabled = true;
  }

  for (const cand of cands) {
    // 上传链（direct）：项目归属由调用方按「单据 project / 凭证 book」给定，不按票面猜；
    // 没给定就跳过并记原因——串项是历史事故，宁可少采不可错采。
    let bm = direct && opt.proId
      ? bmByProId(books, opt.proId)
      : books.get(String(cand.project || ''));
    if (!bm) { out.skipped++; out.items.push({ invNo: cand.invNo, result: 'skipped', reason: `项目 ${cand.project || opt.proId || '空'} 不在易税白名单（books.json），不猜` }); continue; }

    let row;
    try { row = await probe(cand.invNo); } catch (e) {
      out.failed++; out.items.push({ invNo: cand.invNo, result: 'probe-failed', reason: String(e.message).slice(0, 160) }); continue;
    }
    if (!row) { out.skipped++; out.items.push({ invNo: cand.invNo, result: 'not-in-pool', reason: '易税查不到这张票（还没入池/OCR 未完成），下轮再试' }); continue; }
    if (!row.ysInvoiceId) { out.skipped++; out.items.push({ invNo: cand.invNo, result: 'no-ys-id', reason: '易税返回缺票据 ID，不猜' }); continue; }

    // 已采集：只补齐本地标记
    if (COLLECTED.includes(String(row.operateStatus))) {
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
    if (st === 'verified' || st === 'noop' || (r && r.idempotent)) {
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
    : `未提交（跳过 ${out.skipped} 张：已在池/已采集/项目不在白名单）`);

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
    if (cand.id != null) {
      db.prepare(`UPDATE invoice SET collection_status='collected', yishui_id=?, updated_at=?
        WHERE id=? AND IFNULL(collection_status,'')<>'collected'`).run(String(ysInvoiceId), ts, cand.id);
      return;
    }
    // 直通兜底：只拿到票号（本地发票行还没建）时按票号回写
    db.prepare(`UPDATE invoice SET collection_status='collected', yishui_id=?, updated_at=?
      WHERE invoice_no=? AND IFNULL(collection_status,'')<>'collected'`).run(String(ysInvoiceId), ts, String(cand.invNo));
  });
}

/** 手动补跑（POST /api/v3/invoices/collect-run，默认 dry-run） */
async function routeRun({ body } = {}) {
  const b = body || {};
  return run({ limit: Number(b.limit) || undefined, dryRun: b.apply !== true, operator: b.operator || 'web' });
}

module.exports = { run, candidates, routeRun, VERSION };
