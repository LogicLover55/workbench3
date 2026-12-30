'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 凭证 ↔ 发票关系自愈（2026-11-05，rule_version = link-sync-v1）
 *
 * 背景（用户第 4 条）：
 *   「10 期 32 号凭证，OA 已关联，易税状态还显示上传发票或把对应报销单挂上来
 *     （OA、易税、NCC 三者关系不是实时刷新的？）」
 *
 * 根因：三段链路各自一张关系表
 *   oa_voucher_relation      —— 人工/自动「凭证挂单据」
 *   oa_invoice_relation      —— 单据挂发票
 *   invoice_voucher_relation —— 凭证挂发票（环节链的「易税提交/回写」分母就是它）
 * 手工 link-oa 只写第一张，第三张不跟着长，于是 OA 变绿、发票数仍是 0，
 * 环节链落到 `invoice` 段 → 提示"上传发票或把报销单挂上来"。
 *
 * 口径：凭证的发票集合 ≡ 该凭证所有已挂单据的发票集合。
 *   - 新增：单据上有、凭证上缺的票 → 补一条（relation_source='oa_link'）
 *   - 删除：只删 relation_source='oa_link' 且已不在单据集合里的（人工挂的票不动）
 *   - 幂等：重复调用不产生重复行、不改 created_at
 */
const { all, get, run } = require('../support/db');
const { now } = require('../support/date');
const subjRole = require('../support/rules').subjectRole;

const VERSION = 'link-sync-v1';

function docInvoiceIds(voucherId) {
  // 2026-12-16 后续补票（invoice_short_deferred）：多张凭证分次入账，发票关系只认 draft_write
  //   实际挂上的票，不再把单据全部发票自动灌给每张凭证（否则新到票上传即挂旧凭证）。
  return all(`SELECT DISTINCT r.invoice_id AS id
    FROM oa_voucher_relation ovr
    JOIN oa_invoice_relation r ON r.oa_id = ovr.oa_id
    WHERE ovr.voucher_id = ?
      AND NOT EXISTS (SELECT 1 FROM manual_decision md
        WHERE md.object_type='oa' AND md.object_id=CAST(ovr.oa_id AS TEXT)
          AND md.decision_type='invoice_short_deferred')`, [voucherId]).map(x => Number(x.id));
}

/**
 * 凭证角色（是否要发票）
 *
 * 2026-11-09 用户口径：「借款流程虽然有发票附件，但不应该关联到借款记账凭证里边，
 * 没有牵扯到成本、费用科目，关联发票无意义」。
 * 所以按借方科目判：`subjectRole.voucherRole().needInvoice === false` 的凭证
 * （借款 loan / 付款 payment / 收款 receivable 等），一律**不派生发票关系**——
 * 单据上的发票（附件识别结果）保留，只是不挂到这类凭证上。
 *
 * 没有分录时返回 null：判不出角色，保持原行为，不做清空（避免新凭证分录未拉到就误删）。
 */
function roleOf(voucherId) {
  const lines = all(`SELECT subject_path, subject_code, subject_name, debit_cents, credit_cents
    FROM ncc_voucher_line WHERE voucher_id=?`, [voucherId]);
  if (!lines.length) return null;
  return subjRole.voucherRole(lines);
}

/** 全量预加载角色（syncAll 用，避免逐张查分录） */
function loadRoleMap() {
  const byV = new Map();
  for (const l of all(`SELECT voucher_id, subject_path, subject_code, subject_name, debit_cents, credit_cents
      FROM ncc_voucher_line`)) {
    if (!byV.has(l.voucher_id)) byV.set(l.voucher_id, []);
    byV.get(l.voucher_id).push(l);
  }
  const map = new Map();
  for (const [vid, ls] of byV) map.set(vid, subjRole.voucherRole(ls));
  return map;
}

function voucherInvoiceIds(voucherId) {
  return all('SELECT invoice_id, relation_source FROM invoice_voucher_relation WHERE voucher_id=?', [voucherId]);
}

/**
 * 按单据集合对齐凭证的发票关系
 * @param {number} voucherId
 * @param {{apply?:boolean, source?:string, roleMap?:Map}} opt
 * @returns {{voucherId:number, want:number[], have:number[], added:number[], removed:number[], apply:boolean}}
 */
function sync(voucherId, opt = {}) {
  const id = Number(voucherId);
  const apply = opt.apply === true;
  const role = opt.roleMap ? (opt.roleMap.get(id) || null) : roleOf(id);
  // 不需要发票的凭证（借款/付款/收款）：票只跟成本费用科目有关，挂上去环节链会误报「待提交/待回写」
  const skipInvoice = !!(role && role.needInvoice === false);
  const want = skipInvoice ? [] : docInvoiceIds(id);
  const haveRows = voucherInvoiceIds(id);
  const have = haveRows.map(x => Number(x.invoice_id));
  const wantSet = new Set(want);
  const haveSet = new Set(have);

  const added = want.filter(x => !haveSet.has(x));
  // 回收范围：
  //   普通凭证只回收本模块自己加的行（oa_link），人工/继承的关系不动；
  //   不需要发票的凭证（skipInvoice）连 inherit_v1 一起清 —— 票挂在这种凭证上本来就是错的
  //   （实测只有 6 条：10/4 的 5 张 v1 继承票、10/16 的 1 张），manual 始终不动。
  const removable = skipInvoice ? ['oa_link', 'inherit_v1'] : ['oa_link'];
  const removedRows = haveRows
    .filter(x => !wantSet.has(Number(x.invoice_id)) && removable.includes(String(x.relation_source || '')))
    .map(x => ({ invoiceId: Number(x.invoice_id), source: String(x.relation_source || '') }));
  const removed = removedRows.map(x => x.invoiceId);

  const out = {
    voucherId: id, want, have, added, removed, apply, version: VERSION,
    role: role ? role.role : null, skipInvoice,
  };
  if (!apply || (!added.length && !removed.length)) return out;

  const ts = now();
  const src = opt.source || 'oa_link';
  for (const invId of added) {
    run(`INSERT INTO invoice_voucher_relation
        (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,writeback_status,created_at,updated_at)
      VALUES (?,?,?,100,'link-sync',?,1,'pending',?,?)
      ON CONFLICT(invoice_id,voucher_id) DO NOTHING`,
      [invId, id, src, VERSION, ts, ts]);
  }
  for (const r of removedRows) {
    // 按该行自身的 relation_source 删（2026-11-09 修：原先统一用 src='oa_link'，
    // 导致 skipInvoice 时 inherit_v1 的行算出 removed 却删不掉）
    run(`DELETE FROM invoice_voucher_relation
      WHERE invoice_id=? AND voucher_id=? AND relation_source=?`, [r.invoiceId, id, r.source]);
  }
  return out;
}

/** 某张单据被哪些凭证挂着 */
function vouchersOfOa(oaId) {
  return all('SELECT voucher_id FROM oa_voucher_relation WHERE oa_id=?', [Number(oaId)])
    .map(r => Number(r.voucher_id));
}

/**
 * 单据侧刚挂上发票 → 把「凭证挂票」跟着补齐（2026-11-06）
 *
 * 起因（用户第 3 条）：上传发票 + 采集到项目之后，凭证详情仍显示「待上传发票」，
 * 关联发票里也看不到票号 —— 因为上传只写了 `oa_invoice_relation`，
 * 而环节链的分母 `invoice_voucher_relation` 没人补，于是 inv_n=0。
 *
 * 走「单据 → 凭证 → 按单据发票集合对齐」，和手工 link-oa 用的是同一套口径。
 */
function syncByOa(oaId, opt = {}) {
  const ids = vouchersOfOa(oaId);
  const items = ids.map(id => sync(id, opt));
  return {
    oaId: Number(oaId),
    vouchers: ids,
    added: items.reduce((n, x) => n + x.added.length, 0),
    removed: items.reduce((n, x) => n + x.removed.length, 0),
    items,
  };
}

/** 全库对齐（dry 默认）；返回有差异的凭证清单 */
function syncAll(opt = {}) {
  // 已删凭证不参与单据/发票对齐（0016）：它已经不在 NCC，再挂关系只会制造幽灵关联
  const vouchers = opt.book
    ? all('SELECT id FROM ncc_voucher WHERE book=? AND vanished_at IS NULL', [opt.book])
    : all('SELECT id FROM ncc_voucher WHERE vanished_at IS NULL');
  const roleMap = loadRoleMap();
  const diffs = [];
  let added = 0, removed = 0;
  for (const v of vouchers) {
    const r = sync(v.id, { apply: opt.apply === true, source: opt.source, roleMap });
    if (r.added.length || r.removed.length) {
      diffs.push({ voucherId: v.id, added: r.added.length, removed: r.removed.length, skipInvoice: r.skipInvoice });
      added += r.added.length;
      removed += r.removed.length;
    }
  }
  return { vouchers: vouchers.length, touched: diffs.length, added, removed, apply: opt.apply === true, items: diffs.slice(0, 200) };
}

module.exports = { sync, syncAll, syncByOa, docInvoiceIds, vouchersOfOa, roleOf, VERSION };
