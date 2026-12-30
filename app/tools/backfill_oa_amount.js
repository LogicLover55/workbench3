#!/usr/bin/env node
'use strict';
/**
 * OA 金额一次性回填：把"表单已在本地、但 amount_cents 仍为空"的单据补上金额。
 *
 * 产生原因：syncDaily 的金额只在"本轮抓到表单"时计算；新单归档时表单常常晚到，
 * 等表单进库时单据已超出 3 天回看窗口，之后不再重抓 → 金额永久为空。
 *
 * 用法：
 *   node tools/backfill_oa_amount.js            # 预演（默认，只读）
 *   node tools/backfill_oa_amount.js --apply    # 落库
 *   WB3_DB=... node tools/backfill_oa_amount.js --apply   # 指定库（副本演练）
 *
 * 安全：不联网、不调外部系统；只补 null，绝不覆盖已有金额（历史漂移由异常中心暴露）。
 */
const { cfg, withWriteTx, logOperation, now } = require('../backend/localwrite/_core');
const dbm = require('../backend/repo/db');
const S = require('../backend/localwrite/syncDaily');

const apply = process.argv.includes('--apply');
const c = cfg();
const db = dbm.open(c, { write: apply });
try {
  if (!apply) {
    // 预演：走只读连接，用同一个函数但不落库（这里单独跑一遍查询，避免误写）
    const rows = db.prepare(`SELECT id, doc_no, process_type, title FROM oa_document
      WHERE amount_cents IS NULL AND business_scope='in_scope' ORDER BY id`).all();
    console.log(`预演：范围内空金额单据 ${rows.length} 张（未写入）`);
    for (const r of rows.slice(0, 20)) console.log(` - ${r.id} ${r.doc_no} ${r.process_type} ${String(r.title || '').slice(0, 30)}`);
    if (rows.length > 20) console.log(` …其余 ${rows.length - 20} 张`);
    console.log('确认无误后加 --apply 落库');
  } else {
    const out = withWriteTx(w => {
      const r = S._internals.backfillMissingAmounts(w, { labelMap: c.oaFieldMap.map, limit: 5000 });
      if (r.filled) {
        logOperation(w, {
          operationType: 'oa.amount_backfill', objectType: 'oa_document', objectId: 'batch',
          after: { candidates: r.candidates, filled: r.filled, skipped: r.skipped, items: r.items.slice(0, 50) },
          operator: 'cli',
        });
      }
      return r;
    });
    console.log(JSON.stringify({ apply: true, at: now(), ...out, items: out.items.slice(0, 50) }, null, 1));
  }
} finally { try { db.close(); } catch (e) { /* ignore */ } }
