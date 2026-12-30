'use strict';
/**
 * 一致性质检（2026-12-16，收口第二步）：只读重算 vs 库内派生，逐项 diff。
 *
 * 背景：3.0 的派生状态（oa_document.processing_status / next_action / needs_invoice_auto / missing_action
 * 与 exception_item）既有「重算落库」路径，也有历史上「手工改库 / 只改了一半」的路径；派生值一旦与
 * 事实+决策+规则的重算结果不一致，用户就会看到红字或异常不闭环。本工具不改任何东西：
 *   ① 用 statusModel.buildContexts({docIds?}) 从事实 + v3_manual_decision + config/rules 现算；
 *   ② 与库内派生列逐项比对（状态、下一步、需票自动字段、异常缺失/残留）→ 机器可读报告；
 *   ③ 退出码：0 无漂移；1 有漂移（可挂调度器/巡检）；2 运行错误。
 *
 * 用法（在 FinanceWorkbench/app 下；默认只读打开 config/app.json#app.db = data/live.db）：
 *   bin/node.exe --disable-warning=ExperimentalWarning tools/consistency_check.js
 *   bin/node.exe ... tools/consistency_check.js --json --limit 200 --samples 10
 *   bin/node.exe ... tools/consistency_check.js --oa 680,16
 *   WB3_DB=db/test.db bin/node.exe ... tools/consistency_check.js --json
 * 发现漂移后的处置：对涉及的 docIds 走 POST /api/v3/recalc（apply:true）落库后复查；不自动写。
 */
const path = require('node:path');

function nowLocal() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const excKey = e => `${e.exception_type || e.type}|${e.object_type || e.objectType}|${e.object_id != null ? e.object_id : e.objectId}`;

/**
 * 纯比对（不读库）：list 为 statusModel contexts；stored 为 Map(oaId → 库内派生列)；
 * exc 为 { byKey: Map(key → 库内 exception_item 行), derivable: string[] }。
 * 返回 { drift, counts }；samples 由 runCheck 截断。
 */
function diffContexts(list, stored, exc, R) {
  const drift = { status: [], nextAction: [], needFlags: [], exceptionsMissing: [], exceptionsStale: [] };
  const derivable = new Set((exc && exc.derivable) || (R && R.exceptions && R.exceptions.derivable) || []);
  const storedExc = (exc && exc.byKey) || new Map();

  const derivedKeys = new Set();
  const scope = { oa: new Set(), invoice: new Set(), attachment: new Set() };

  for (const c of list) {
    const id = Number(c.oa.id);
    const s = stored.get(id);
    scope.oa.add(String(id));
    for (const i of c.invoices || []) scope.invoice.add(String(i.invoiceNo));
    for (const a of c.attachments || []) scope.attachment.add(String(a.id));

    if (s) {
      const st = c.status.status;
      if ((s.processing_status || null) !== (st || null)) {
        drift.status.push({ oaId: id, docNo: c.oa.docNo, stored: s.processing_status || null, computed: st || null });
      }
      const na = c.status.nextAction || null;
      if ((s.next_action || null) !== na) {
        drift.nextAction.push({ oaId: id, docNo: c.oa.docNo, stored: s.next_action || null, computed: na });
      }
      // 需票自动字段：只在没有人工结论（needs_invoice_final IS NULL）且判定来源为类目（type）时由重算回写
      if (s.needs_invoice_final == null && c.needJudge && c.needJudge.source === 'type') {
        const expAuto = c.needJudge.need ? 1 : 0;
        const gotAuto = s.needs_invoice_auto == null ? null : Number(s.needs_invoice_auto);
        if (gotAuto !== expAuto) {
          drift.needFlags.push({ oaId: id, docNo: c.oa.docNo, field: 'needs_invoice_auto', stored: gotAuto, computed: expAuto });
        }
        if (c.needJudge.need === true && c.needJudge.action) {
          const expAct = String(c.needJudge.action);
          const gotAct = s.missing_action == null ? null : String(s.missing_action);
          if (gotAct !== expAct) {
            drift.needFlags.push({ oaId: id, docNo: c.oa.docNo, field: 'missing_action', stored: gotAct, computed: expAct });
          }
        }
      }
    }
    for (const e of c.exceptions || []) {
      const k = excKey(e);
      derivedKeys.add(k);
      const row = storedExc.get(k);
      if (!row) drift.exceptionsMissing.push({ key: k, oaId: id, docNo: c.oa.docNo, reason: e.reason ? String(e.reason).slice(0, 80) : null });
      else if (row.status === 'open' || row.status === 'handling') {
        // 同键在库且 open：键一致即算对上（文案差异不在此报，避免历史措辞升级造成噪声）
      }
    }
  }

  for (const row of storedExc.values()) {
    if (row.status !== 'open' && row.status !== 'handling') continue;
    if (!derivable.has(row.exception_type)) continue;            // 非派生异常（存量/人工）不在此比对
    if (row.exception_type === 'oa_doc_not_found') continue;      // 全局孤儿票扫描另行处理
    const k = excKey(row);
    if (derivedKeys.has(k)) continue;
    const inScope = (row.object_type === 'oa' && scope.oa.has(String(row.object_id)))
      || (row.object_type === 'invoice' && scope.invoice.has(String(row.object_id)))
      || (row.object_type === 'attachment' && scope.attachment.has(String(row.object_id)));
    if (!inScope) continue;
    drift.exceptionsStale.push({
      key: k, id: row.id, status: row.status,
      oaId: row.object_type === 'oa' ? Number(row.object_id) : null,
      reason: row.reason ? String(row.reason).slice(0, 80) : null,
    });
  }
  const counts = {
    status: drift.status.length, nextAction: drift.nextAction.length, needFlags: drift.needFlags.length,
    exceptionsMissing: drift.exceptionsMissing.length, exceptionsStale: drift.exceptionsStale.length,
  };
  return { drift, counts, checked: list.length };
}

/** 读库执行（只读连接由 runtime 保证；本文件不 open 写连接） */
function runCheck({ docIds = null, limit = 0, samples = 15 } = {}) {
  const { rt } = require('../backend/app/queries/_runtime');
  const sm = require('../backend/app/queries/statusModel');
  const r = rt();
  const opt = {};
  if (Array.isArray(docIds) && docIds.length) opt.docIds = docIds.map(Number).filter(Boolean);
  if (Number(limit) > 0) opt.limit = Number(limit);
  const { list } = sm.buildContexts(opt);

  const stored = new Map(r.repo.all(
    'SELECT id, doc_no, processing_status, next_action, needs_invoice_auto, missing_action, needs_invoice_final FROM v3_oa_document'
  ).map(row => [Number(row.id), row]));
  const storedExc = r.repo.all('SELECT id, exception_type, object_type, object_id, status, reason, recommended_action FROM v3_exception_item');
  const byKey = new Map(storedExc.map(row => [excKey(row), row]));

  const out = diffContexts(list, stored, { byKey, derivable: r.R.exceptions.derivable }, r.R);
  const cap = n => (Number(samples) > 0 ? Number(samples) : 15);
  const trim = arr => arr.slice(0, cap());
  const driftCount = Object.values(out.counts).reduce((a, b) => a + b, 0);
  return {
    ok: driftCount === 0,
    checked: out.checked,
    db: path.basename(r.db.file || '') || String(r.db.file || ''),
    generatedAt: nowLocal(),
    driftCount,
    counts: out.counts,
    samples: {
      status: trim(out.drift.status),
      nextAction: trim(out.drift.nextAction),
      needFlags: trim(out.drift.needFlags),
      exceptionsMissing: trim(out.drift.exceptionsMissing),
      exceptionsStale: trim(out.drift.exceptionsStale),
    },
  };
}

function fmtHuman(rep) {
  const lines = [];
  lines.push('一致性对账（只读重算 vs 库内派生）');
  lines.push(`库：${rep.db}　检查单据：${rep.checked} 张（in_scope）　时间：${rep.generatedAt}`);
  if (rep.ok) {
    lines.push('结果：OK — 状态 / 下一步 / 需票自动字段 / 异常 全部一致（0 处漂移）');
    return lines.join('\n');
  }
  const c = rep.counts;
  lines.push(`结果：DRIFT — 共 ${rep.driftCount} 处：状态 ${c.status} / 下一步 ${c.nextAction} / 需票字段 ${c.needFlags} / 异常缺失 ${c.exceptionsMissing} / 异常残留 ${c.exceptionsStale}`);
  const sec = (title, arr, f) => {
    if (!arr.length) return;
    lines.push(`  ${title}：`);
    for (const x of arr) lines.push(`   - ${f(x)}`);
  };
  sec('状态漂移 [单据] 库内 → 重算', rep.samples.status, x => `#${x.oaId} ${x.docNo || ''}：${x.stored} → ${x.computed}`);
  sec('下一步漂移 [单据] 库内 → 重算', rep.samples.nextAction, x => `#${x.oaId} ${x.docNo || ''}：${x.stored} → ${x.computed}`);
  sec('需票字段漂移 [单据]', rep.samples.needFlags, x => `#${x.oaId} ${x.docNo || ''} ${x.field}：${x.stored} → ${x.computed}`);
  sec('异常应派生但库内缺行', rep.samples.exceptionsMissing, x => `${x.key}（单据 #${x.oaId}）${x.reason || ''}`);
  sec('异常库内仍 open 但已不再派生', rep.samples.exceptionsStale, x => `${x.key}（行 #${x.id} / ${x.status}）${x.reason || ''}`);
  lines.push('处置：对涉及单据跑 POST /api/v3/recalc {docIds:[...], apply:true} 落库后复查；本工具不自动写。');
  return lines.join('\n');
}

function parseArgs(argv) {
  const opt = { json: false, limit: 0, samples: 15, docIds: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opt.json = true;
    else if (a === '--help' || a === '-h') opt.help = true;
    else if (a === '--limit') opt.limit = Number(argv[++i]) || 0;
    else if (a === '--samples') opt.samples = Number(argv[++i]) || 0;
    else if (a === '--oa') opt.docIds = String(argv[++i] || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
    else throw new Error(`未知参数：${a}（--help 看用法）`);
  }
  return opt;
}

if (require.main === module) {
  try {
    const opt = parseArgs(process.argv.slice(2));
    if (opt.help) {
      console.log('用法：tools/consistency_check.js [--json] [--limit N] [--oa 1,2,3] [--samples N]');
      console.log('默认只读打开 config/app.json#app.db（data/live.db）；WB3_DB 环境变量可指向别的库（如 db/test.db）。');
      process.exit(0);
    }
    const rep = runCheck(opt);
    if (opt.json) console.log(JSON.stringify(rep, null, 2));
    else console.log(fmtHuman(rep));
    process.exitCode = rep.ok ? 0 : 1;
  } catch (e) {
    console.error(`consistency_check 运行失败：${e && e.stack ? e.stack : e}`);
    process.exitCode = 2;
  }
}

module.exports = { runCheck, diffContexts, fmtHuman, parseArgs };
