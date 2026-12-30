'use strict';
/**
 * B1 购买方税号字典 + 批量补全（2026-12-21 用户授权开工）
 *
 * 做什么：
 *   ① 字典：buyer_name → tax_no，自动学习（库里已有税号的票按名称分组取众数）+ 白名单兜底
 *      （config/rules/invoice-buyer.json 的 allowKeywords / allowTaxNos）。
 *   ② 批量补全：缺税号的票按「购买方名称」分组，一组一个 UPDATE、一条 operation_log（日志 1 条 + N 张）。
 *   ③ 新票入库自动带出：taxNoForName() 给 invoiceRepo.upsertFromOcr 用（有购买方名称时自动填税号）。
 * 原则：
 *   - 只补空缺（buyer_tax_no 为空 / 「空」），绝不覆盖已有税号；
 *   - 同一名称对应多个税号且并列第一 → 不学、不补（宁可不补，也不猜）；
 *   - 只写本地 SQLite，不碰易税 / NCC / OA。
 */
const fs = require('node:fs');
const path = require('node:path');
const { cfg, withWriteTx, now, logOperation } = require('./_core');
const dbm = require('../repo/db');
const R = require('../domain/rules/buyerTax');

const VERSION = 'buyer-tax-dict-v1';
const APP = path.join(__dirname, '..', '..');

/** 白名单配置：优先 cfg().rules.invoiceBuyer，读不到直接读文件（供 invoiceRepo 在查询层复用） */
function whitelistCfg() {
  try {
    const c = cfg();
    if (c && c.rules && c.rules.invoiceBuyer) return c.rules.invoiceBuyer;
  } catch (e) { /* 落到直接读文件 */ }
  try {
    return JSON.parse(fs.readFileSync(path.join(APP, 'config', 'rules', 'invoice-buyer.json'), 'utf8'));
  } catch (e) { return {}; }
}

const SAMPLE_SQL = `SELECT buyer_name, buyer_tax_no, COUNT(*) n FROM invoice
  WHERE IFNULL(TRIM(buyer_name),'')<>'' AND IFNULL(TRIM(buyer_tax_no),'')<>''
  GROUP BY buyer_name, buyer_tax_no`;

/** 用已打开的连接建字典 */
function buildDict(db) {
  const rows = db.prepare(SAMPLE_SQL).all();
  return R.buildDict(rows, whitelistCfg());
}

/** 缺失税号的票（名称为空的不算：没名称无从判断） */
const MISS_SQL = `SELECT id, buyer_name FROM invoice
  WHERE IFNULL(TRIM(buyer_name),'')<>''
    AND (IFNULL(TRIM(buyer_tax_no),'')='' OR TRIM(buyer_tax_no) IN ('空','无','-','—','/'))
  ORDER BY id`;

/** 预览：按名称分组，能命中字典的 → groups，命中不了的 → unmatched */
function preview(db) {
  const dict = buildDict(db);
  const rows = db.prepare(MISS_SQL).all();
  const groups = new Map();
  const unmatched = new Map();
  for (const r of rows) {
    const nm = R.normName(r.buyer_name);
    const d = dict[nm];
    if (!d) { unmatched.set(nm, (unmatched.get(nm) || 0) + 1); continue; }
    if (!groups.has(nm)) groups.set(nm, { name: String(r.buyer_name).trim(), taxNo: d.taxNo, source: d.source, count: 0, ids: [] });
    const g = groups.get(nm);
    g.count++; g.ids.push(r.id);
  }
  const gs = [...groups.values()];
  return {
    version: VERSION,
    dictSize: Object.keys(dict).length,
    groups: gs,
    unmatched: [...unmatched.entries()].map(([name, count]) => ({ name, count })),
    total: gs.reduce((s, g) => s + g.count, 0),
  };
}

/** 单张票入库时按名称带出税号（新票自动带出；找不到返回 ''）。传 db 复用现有连接，不另开。 */
function taxNoForName(name, db) {
  const nm = R.normName(name);
  if (!nm) return '';
  let own = null;
  try {
    const conn = db || (own = dbm.open(cfg()));
    const dict = buildDict(conn);
    return (dict[nm] && dict[nm].taxNo) || '';
  } catch (e) {
    return '';
  } finally { try { if (own) own.close(); } catch (e) { /* ignore */ } }
}

/**
 * POST /api/invoices/buyer-tax/fill
 * body: { apply?: boolean, operator?: string }
 *   apply !== true → 只预览（dryRun，不改库）
 *   apply === true → 按名称分组批量补全（每组 1 条 operation_log）
 */
async function fill({ body } = {}) {
  const b = body || {};
  const c = cfg();
  const db = dbm.open(c);
  try {
    const pv = preview(db);
    if (b.apply !== true) return { dryRun: true, ...pv, updated: 0, logCount: 0 };
    if (!pv.total) return { dryRun: false, ...pv, updated: 0, logCount: 0, note: '没有需要补全的购买方税号' };
    const ts = now();
    const batchId = `taxfill-${ts}`;
    const batchSummary = { label: '补全购买方税号', total: pv.total, groups: pv.groups.length };
    const w = withWriteTx(wdb => {
      let updated = 0, logs = 0;
      const upd = wdb.prepare(`UPDATE invoice SET buyer_tax_no=?, updated_at=?
        WHERE id=? AND (IFNULL(TRIM(buyer_tax_no),'')='' OR TRIM(buyer_tax_no) IN ('空','无','-','—','/'))`);
      for (const g of pv.groups) {
        let n = 0;
        for (const id of g.ids) n += Number(upd.run(g.taxNo, ts, id).changes || 0);
        if (!n) continue;
        updated += n; logs++;
        logOperation(wdb, {
          operationType: 'invoice_buyer_tax_fill', objectType: 'invoice_batch', objectId: g.name,
          before: { buyerTaxNo: null, count: n },
          after: { buyerTaxNo: g.taxNo, source: g.source, count: n, ids: g.ids.slice(0, 200) },
          operator: b.operator || 'web', batchId, batchSummary,
        });
      }
      return { updated, logCount: logs };
    });
    return {
      dryRun: false, ...pv, ...w,
      note: `已按名称分组补全 ${w.updated} 张（${w.logCount} 组），每组 1 条日志`,
    };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

module.exports = { fill, preview, buildDict, taxNoForName, whitelistCfg, VERSION };
