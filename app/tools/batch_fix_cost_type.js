'use strict';
/**
 * 批量纠正易税费用类型（2026-12-10）
 *
 * 用于：凭证记账科目要求的费用类型 与 易税现值不符、且已提交（10/15）的票。
 * 走网关 yishui.rewrite 多步：取消验收 → 取消提交 → 补算抵扣 → 重提 → 恢复验收，
 * 每步 ≥4s 节流、写前/写后回读、失败自动补偿（与单张手工纠正同一条链路）。
 *
 * 数据来源：tools/audit_cost_type_mismatch.js --json 产出的明细。
 * 只处理「易税现值 = 其他(202)」的兜底项（提交时漏选），具体类型互换需人工判断，不在此脚本范围。
 *
 * 用法：
 *   node tools/batch_fix_cost_type.js --audit tmp/cost_audit.json            # 干跑，打印将执行的清单
 *   node tools/batch_fix_cost_type.js --audit tmp/cost_audit.json --apply
 *   node tools/batch_fix_cost_type.js --audit tmp/cost_audit.json --apply --period 2026-10
 */
const fs = require('node:fs');
const path = require('node:path');
const dbm = require('../backend/repo/db');
const { load } = require('../backend/app/config');

const argv = process.argv.slice(2);
const argOf = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const APPLY = argv.includes('--apply');
const AUDIT = argOf('--audit');
const PERIOD = argOf('--period');
const ONLY_202 = !argv.includes('--all');

(async () => {
  if (!AUDIT) { console.error('缺 --audit <审计json>'); process.exit(1); }
  const audit = JSON.parse(fs.readFileSync(path.resolve(AUDIT), 'utf8'));
  const cfg = load();
  const db = dbm.open(cfg, { readOnly: true });

  let rows = (audit.mismatch || []).filter(r => r.planCostType);
  if (PERIOD) rows = rows.filter(r => r.period === PERIOD);
  if (ONLY_202) rows = rows.filter(r => String(r.ysCostType || '') === '202');

  const jobs = [];
  for (const r of rows) {
    const ys = db.prepare(`SELECT source_invoice_id sid, pro_id, operate_status st, book_period, book_no, amount_tax_cents amt, cost_type
        FROM v3_yishui_invoice_line WHERE inv_no=? AND IFNULL(source_invoice_id,'')<>''`).all(r.invNo);
    // 一张票可能拆多行；只挑目标期间+号那行（或唯一一行）
    const hit = ys.filter(x => String(x.book_period || '') === r.period && String(x.book_no || '') === String(r.voucherNo));
    const use = hit.length ? hit : (ys.length === 1 ? ys : []);
    if (!use.length) { console.log('SKIP 多行无法定位', r.invNo); continue; }
    for (const l of use) {
      const inv = db.prepare('SELECT invoice_type, tax_cents FROM v3_invoice WHERE invoice_no=?').get(r.invNo) || {};
      jobs.push({ label: `${r.period} 第${r.voucherNo}号 ${r.invNo}`,
        payload: { invNo: r.invNo, ysInvoiceId: l.sid, proId: String(l.pro_id),
          invType: inv.invoice_type || 'T0', taxCents: Number(inv.tax_cents || 0),
          bookPeriod: r.period, bookNo: String(r.voucherNo), costType: String(r.planCostType) },
        from: `${r.ysCostName || ''}(${r.ysCostType || ''})`, to: `${r.planCostName || ''}(${r.planCostType})`, st: l.st });
    }
  }
  db.close();

  console.log(`待纠正 ${jobs.length} 张：`);
  for (const j of jobs) console.log(`  ${j.label} | ${j.from} → ${j.to} | 状态 ${j.st}`);
  if (!APPLY) { console.log('\n[dry] 加 --apply 才执行'); return; }

  const rt = require('../backend/gateway/runtime');
  const gw = rt.ensureLocal(cfg);
  if (!gw) { console.error('网关未初始化（外部写非 live）'); process.exit(1); }

  const okList = [], failList = [];
  for (const j of jobs) {
    console.log(`\n=== ${j.label}  ${j.from} → ${j.to}`);
    try {
      const r = await gw.submit('yishui', 'rewrite', j.payload, {});
      const steps = (r.steps || []).map(s => `${s.label}:${s.status}`).join(' → ');
      console.log(`  ${r.status} ok=${r.ok} noop=${r.noop || false}  ${steps}`);
      if (r.reason) console.log('  reason: ' + String(r.reason).slice(0, 200));
      if (r.compensation) console.log('  compensation: ' + JSON.stringify(r.compensation).slice(0, 200));
      const rb = r.verify && r.verify.readback;
      if (rb) console.log('  readback: ' + JSON.stringify(rb));
      if (r.ok && !r.noop && String(rb && rb.costType) === String(j.payload.costType)) okList.push(j.label);
      else failList.push({ label: j.label, reason: r.reason || JSON.stringify(rb || {}) });
    } catch (e) { console.log('  抛错 ' + (e.code || '') + ' ' + e.message); failList.push({ label: j.label, reason: e.message }); }
  }
  rt.closeLocal();

  console.log(`\n===== 结果：成功 ${okList.length} / 失败 ${failList.length} =====`);
  for (const f of failList) console.log('  失败 ' + f.label + ' : ' + String(f.reason).slice(0, 160));
  fs.writeFileSync(path.resolve('tmp/batch_cost_fix_result.json'), JSON.stringify({ at: new Date().toISOString(), okList, failList }, null, 1));
  console.log('结果已写 tmp/batch_cost_fix_result.json');
})();
