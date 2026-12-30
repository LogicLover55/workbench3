'use strict';
/**
 * 报销发票明细「确认无票」冷却缓存（2026-12-09 新建）
 *
 * 为什么需要：
 *   oa_reimb_invoices.syncFromOa 的候选口径是「report 类 + 在范围 + 无任何发票关联」。
 *   但 OA 的「材料申请单」（CLSQD…XT）process_type 同样是 report，表单里却根本没有
 *   `fdInovices_Form` 发票明细块 → 永远 no-invoice-row，永远留在候选里，每次同步都被
 *   重抓一遍（1.4s/单，并发 4）。实测 21:32:53 / 21:33:22 / 21:33:44 连续三轮，候选
 *   都是同一批 10 单、建票 0，白花 2.9~8.2s。
 *
 * 做法：
 *   把「抓过且确认 no-invoice-row」的单按 docNo 记进 data/oa_reimb_inv_skip.json，
 *   冷却期内（默认 7 天）不再当候选；冷却期过了自动重试一次 —— 万一用户后来回填了票，
 *   7 天内也会被重新发现，不会永久漏掉。
 *
 * 边界：
 *   - 只缓存 no-invoice-row。抓取失败（超时/会话过期）不缓存，下轮照抓。
 *   - 缓存读写失败一律静默：这是性能优化，不允许影响同步结论。
 *   - WB3_REIMB_SKIP_DAYS=0 可关闭（排障/强制全量重抓）；负数也按 0 处理。
 *   - 文件可随时删除，删了就是全量重抓一轮，无副作用。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DAYS = 7;
const PRUNE_DAYS = 30;          // 超过 30 天没再被确认的条目在保存时清掉，防文件长期膨胀
const DAY_MS = 86400000;

/** 冷却天数：环境变量优先，非法值/负数回落默认或 0 */
function coolingDays() {
  const raw = process.env.WB3_REIMB_SKIP_DAYS;
  if (raw == null || raw === '') return DEFAULT_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_DAYS;
  return n;
}

function fileOf(root) {
  return path.join(root, 'data', 'oa_reimb_inv_skip.json');
}

function load(root) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (e) {
    return {};   // 不存在/损坏都按空处理
  }
}

function save(root, map) {
  try {
    fs.mkdirSync(path.dirname(fileOf(root)), { recursive: true });
    fs.writeFileSync(fileOf(root), JSON.stringify(map, null, 1));
    return true;
  } catch (e) {
    return false;   // 缓存写失败不影响同步
  }
}

/** 条目是否仍在冷却期（纯函数，便于测试） */
function isCooling(entry, nowMs, days) {
  if (!entry || typeof entry !== 'object') return false;
  const d = Number.isFinite(days) ? days : DEFAULT_DAYS;
  if (d <= 0) return false;
  const t = Date.parse(entry.checkedAt || '');
  if (!Number.isFinite(t)) return false;
  const age = nowMs - t;
  if (age < 0) return false;            // 未来时间戳（时钟回拨）视为不冷却，宁可多抓
  return age < d * DAY_MS;
}

/**
 * 从候选里剔除冷却期内的「确认无票」单。
 * @returns {{keep:Array, skipped:number, skippedDocNos:string[]}}
 */
function filterCandidates(root, cands, opt = {}) {
  const nowMs = Number.isFinite(opt.nowMs) ? opt.nowMs : Date.now();
  const days = Number.isFinite(opt.days) ? opt.days : coolingDays();
  if (days <= 0 || !Array.isArray(cands) || !cands.length) {
    return { keep: cands || [], skipped: 0, skippedDocNos: [] };
  }
  const map = load(root);
  const keep = [];
  const skippedDocNos = [];
  for (const x of cands) {
    const no = String((x && x.doc_no) || '');
    if (no && isCooling(map[no], nowMs, days)) { skippedDocNos.push(no); continue; }
    keep.push(x);
  }
  return { keep, skipped: skippedDocNos.length, skippedDocNos };
}

/** 记录一批「确认无票」的单据（幂等，重复记只刷新时间） */
function rememberNoInvoice(root, docNos, opt = {}) {
  const nowMs = Number.isFinite(opt.nowMs) ? opt.nowMs : Date.now();
  const list = (docNos || []).map(x => String(x || '')).filter(Boolean);
  if (!list.length) return { recorded: 0 };
  const map = load(root);
  const iso = new Date(nowMs).toISOString();
  for (const no of list) map[no] = { checkedAt: iso, result: 'no-invoice-row' };
  // 清理长期没再确认的条目
  for (const [k, v] of Object.entries(map)) {
    const t = Date.parse((v && v.checkedAt) || '');
    if (!Number.isFinite(t) || nowMs - t > PRUNE_DAYS * DAY_MS) delete map[k];
  }
  save(root, map);
  return { recorded: list.length, total: Object.keys(map).length };
}

module.exports = {
  coolingDays, isCooling, filterCandidates, rememberNoInvoice, fileOf,
  _internals: { load, save, DEFAULT_DAYS, PRUNE_DAYS },
};
