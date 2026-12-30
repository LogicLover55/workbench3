'use strict';
/**
 * 全库审计：易税费用类型 vs 凭证记账科目应然费用类型（2026-12-10）
 *
 * 目的：257 号抽查发现 16 张票「费用类型不符」，要判断是个案还是普遍问题，
 * 并给出每张的责任来源（是否经 3.0 网关写过、写的时候推的是什么）。
 *
 * 纯只读：只用 v3_ 视图 + 本地镜像，不连易税、不动库。
 *
 * 用法：
 *   node tools/audit_cost_type_mismatch.js                 # 全库
 *   node tools/audit_cost_type_mismatch.js --period 2026-10
 *   node tools/audit_cost_type_mismatch.js --json out.json # 同时存 JSON 明细
 */
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('../backend/app/config').load();
const dbm = require('../backend/repo/db');

const argv = process.argv.slice(2);
const argOf = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const PERIOD = argOf('--period');
const OUT = argOf('--json');

const db = dbm.open(cfg, { readOnly: true });
const Q = require('../backend/app/queries');

const pad = n => String(n).padStart(2, '0');

(async () => {
  let vids = db.prepare(`SELECT DISTINCT voucher_id id FROM v3_invoice_voucher_relation_active`).all().map(r => r.id);
  if (PERIOD) {
    const set = new Set(db.prepare(`SELECT id FROM v3_ncc_voucher_active WHERE fiscal_year||'-'||printf('%02d',period)=?`).all(PERIOD).map(r => r.id));
    vids = vids.filter(id => set.has(id));
  }
  const mismatch = [];   // 真不符：两边都有值、且 ID 或名称都对不上
  const lockedDiff = []; // 已认证/已转出：差异存在但已固化，不可自动改
  const noPlan = [];     // 推不出应然：凭证有多个成本科目且票无草稿绑定
  const noYs = [];       // 易税侧无费用类型
  const ok = [];
  let scanned = 0;

  for (const vid of vids) {
    let d;
    try { d = await Q.voucherDetail(vid); } catch (e) { console.error('skip voucher', vid, e.message); continue; }
    if (!d || !Array.isArray(d.invoices)) continue;
    scanned++;
    const head = `${d.fiscalYear || ''}-${pad(d.period || 0)} 第${d.voucherNo}号 ${String(d.summary || '').slice(0, 16)}`;
    for (const inv of d.invoices) {
      const rec = { vid, head, book: d.book, voucherNo: d.voucherNo, period: `${d.fiscalYear}-${pad(d.period)}`,
        invNo: inv.invoice_no, invId: inv.id, totalCents: inv.total_cents,
        ysCostType: inv.ys_cost_type || null, ysCostName: inv.ys_cost_name || null,
        planCostType: inv.planCostType || null, planCostName: inv.planCostName || null,
        subjectCode: inv.subjectCode || null, subjectName: inv.subjectName || null,
        subjectSource: inv.subjectSource || null, costMatch: inv.costMatch, costMatchBy: inv.costMatchBy || null };
      if (inv.costMatch === 'locked') lockedDiff.push(rec);
      else if (inv.costMatch === false) mismatch.push(rec);
      else if (inv.costMatch === null && inv.planCostType == null && !inv.planCostName) noPlan.push(rec);
      else if (inv.costMatch === null) noYs.push(rec);
      else ok.push(rec);
    }
  }

  // 归因：这张票的易税行是否被 3.0 网关写过
  const ysIds = new Map();  // invNo -> Set(ysId)
  for (const r of [...mismatch, ...noYs]) {
    if (ysIds.has(r.invNo)) continue;
    const ids = db.prepare(`SELECT source_invoice_id FROM v3_yishui_invoice_line WHERE inv_no=? AND IFNULL(source_invoice_id,'')<>''`).all(r.invNo).map(x => x.source_invoice_id);
    ysIds.set(r.invNo, new Set(ids));
  }
  function originOf(r) {
    const ids = [...(ysIds.get(r.invNo) || [])];
    if (!ids.length) return '无易税行ID';
    const ph = ids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT action, status, created_at FROM v3_external_write
        WHERE target='yishui' AND status='verified' AND (request_json LIKE '%'||?||'%')
        ORDER BY id DESC LIMIT 5`).all(ids[0]);
    if (rows.length) return `3.0写过(${rows.map(x => x.action).join('/')})`;
    const legacy = db.prepare(`SELECT COUNT(*) c FROM v3_yishui_invoice_line WHERE inv_no=? AND operate_status IN ('10','15','20','25')`).get(r.invNo).c;
    return `非3.0写入(历史/v1或人工), 已提交行${legacy}`;
  }

  console.log('\n===== 汇总 =====');
  console.log('扫描凭证', scanned, '张；票', ok.length + mismatch.length + lockedDiff.length + noPlan.length + noYs.length, '张');
  console.log('  一致        ', ok.length);
  console.log('  不一致      ', mismatch.length);
  console.log('  已认证差异  ', lockedDiff.length);
  console.log('  推不出应然  ', noPlan.length);
  console.log('  易税无值    ', noYs.length);

  const groupBy = (arr, f) => { const m = new Map(); for (const x of arr) { const k = f(x); m.set(k, (m.get(k) || 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]); };

  if (mismatch.length) {
    console.log('\n===== 不一致分布（应然费用类型）=====');
    for (const [k, c] of groupBy(mismatch, r => `${r.planCostName || r.planCostType || '?'}(${r.planCostType || '?'})`)) console.log('  ', k, c);
    console.log('\n===== 不一致分布（易税现值）=====');
    for (const [k, c] of groupBy(mismatch, r => `${r.ysCostName || '空'}(${r.ysCostType || '空'})`)) console.log('  ', k, c);
    console.log('\n===== 不一致分布（记账科目）=====');
    for (const [k, c] of groupBy(mismatch, r => `${r.subjectCode || '?'} ${String(r.subjectName || '').split(/[\\/]/).pop()}`)) console.log('  ', k, c);
    console.log('\n===== 不一致分布（期间）=====');
    for (const [k, c] of groupBy(mismatch, r => r.period)) console.log('  ', k, c);
    for (const r of mismatch) r.origin = originOf(r);
    console.log('\n===== 不一致分布（写入来源）=====');
    for (const [k, c] of groupBy(mismatch, r => r.origin.split(',')[0])) console.log('  ', k, c);
    console.log('\n===== 明细（前 60）=====');
    for (const r of mismatch.slice(0, 60)) {
      console.log(`  ${r.period} 第${r.voucherNo}号 | ${r.invNo} | 易税 ${r.ysCostName || '空'}(${r.ysCostType || '-'}) → 应 ${r.planCostName || r.planCostType || '?'} | ${r.subjectCode} | ${r.origin}`);
    }
  }

  if (lockedDiff.length) {
    console.log('\n===== 已认证差异（费用类型随认证固化，网关禁改）=====');
    for (const r of lockedDiff) console.log(`  ${r.period} 第${r.voucherNo}号 | ${r.invNo} | 易税 ${r.ysCostName || '空'}(${r.ysCostType || '-'}) → 应 ${r.planCostName || r.planCostType || '?'} | 科目 ${r.subjectCode}`);
  }

  if (noPlan.length) {
    console.log('\n===== 推不出应然（无草稿绑定且多成本科目）前 15 =====');
    for (const r of noPlan.slice(0, 15)) console.log(`  ${r.period} 第${r.voucherNo}号 | ${r.invNo} | 易税 ${r.ysCostName || '空'}`);
  }
  if (noYs.length) {
    console.log('\n===== 易税无费用类型 前 15 =====');
    for (const r of noYs.slice(0, 15)) console.log(`  ${r.period} 第${r.voucherNo}号 | ${r.invNo} | 应 ${r.planCostName || r.planCostType || '?'}`);
  }

  if (OUT) {
    fs.writeFileSync(path.resolve(OUT), JSON.stringify({ mismatch, lockedDiff, noPlan, noYs, summary: { scanned, ok: ok.length, mismatch: mismatch.length, lockedDiff: lockedDiff.length, noPlan: noPlan.length, noYs: noYs.length } }, null, 1));
    console.log('\n明细已写入', path.resolve(OUT));
  }
  db.close();
})();
