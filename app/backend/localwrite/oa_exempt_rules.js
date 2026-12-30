'use strict';
/**
 * B2 免流程规则表（2026-12-21 用户授权）：config/rules/oa-exempt-rules.json + 批量声明/撤销。
 *
 * 做什么：
 *   - suggestions：列出「待关联单据」的凭证（未免流程 / 未人工核实 / 未删除 / 没挂 OA 单据）里命中规则的，
 *     按规则分组返回（只读，不改库）。
 *   - batchExempt：按规则批量声明「本凭证无流程」（body.apply=true 才写；每张 1 条日志 + 1 条批次汇总）。
 *   - undoByRule：撤销某条规则批量声明过的凭证（单张撤销仍走 vouchers.oaExempt）。
 * 原则：规则表只列能明确判定的模式（摘要关键词，必要时加科目前缀）；拿不准的不列、不自动处理。
 * 只写本地 SQLite，不碰 NCC / 易税 / OA。
 */
const fs = require('node:fs');
const path = require('node:path');
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const R = require('../domain/rules/oaExempt');

const APP = path.join(__dirname, '..', '..');
const RULES_FILE = path.join(APP, 'config', 'rules', 'oa-exempt-rules.json');
const VERSION = 'oa-exempt-rules-v1';

/** 每次现读文件：改规则（停用/加词）不用重启服务 */
function loadRules() {
  try {
    const j = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
    return Array.isArray(j.rules) ? j.rules : [];
  } catch (e) { return []; }
}

const CAND_SQL = `SELECT v.id, v.book, v.period, v.voucher_no, v.summary FROM ncc_voucher v
  WHERE IFNULL(v.oa_exempt,0)=0 AND IFNULL(v.manual_closed,0)=0 AND v.vanished_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM oa_voucher_relation r WHERE r.voucher_id=v.id)`;

function candidates(db, { book, period, ids } = {}) {
  const where = []; const args = [];
  if (book) { where.push('v.book=?'); args.push(String(book)); }
  if (period) { where.push('v.period=?'); args.push(String(period)); }
  let rows = db.prepare(CAND_SQL + (where.length ? ' AND ' + where.join(' AND ') : '')
    + ' ORDER BY v.book, v.period, v.voucher_no').all(...args);
  if (Array.isArray(ids) && ids.length) {
    const s = new Set(ids.map(Number));
    rows = rows.filter(r => s.has(Number(r.id)));
  }
  return rows;
}

/** 命中清单：同一凭证只归第一条命中的规则（规则表顺序即优先级） */
function collect(db, opt = {}) {
  const rules = loadRules();
  const list = candidates(db, opt);
  const lineStmt = db.prepare('SELECT subject_code FROM ncc_voucher_line WHERE voucher_id=?');
  const groups = new Map();
  for (const v of list) {
    const codes = lineStmt.all(v.id).map(x => String(x.subject_code || ''));
    const hit = R.suggest({ summary: v.summary, subjectCodes: codes }, rules);
    if (!hit) continue;
    if (opt.ruleId && hit.id !== opt.ruleId) continue;
    if (!groups.has(hit.id)) groups.set(hit.id, { id: hit.id, label: hit.label, note: hit.note, count: 0, vouchers: [] });
    const g = groups.get(hit.id);
    g.count++;
    g.vouchers.push({ id: v.id, book: v.book, period: v.period, voucherNo: v.voucher_no, summary: v.summary });
  }
  const gs = [...groups.values()];
  return { version: VERSION, total: gs.reduce((s, g) => s + g.count, 0), rules: gs };
}

/** GET /api/v3/vouchers/exempt-suggestions?book=&period= */
function suggestions({ query } = {}) {
  const q = query || {};
  const db = dbm.open(cfg());
  try { return collect(db, { book: q.book || null, period: q.period || null }); }
  finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/**
 * POST /api/vouchers/oa-exempt/batch
 * body: { apply?: boolean, book?, period?, ruleId?, ids?, operator? }
 */
function batchExempt({ body } = {}) {
  const b = body || {};
  const db = dbm.open(cfg());
  try {
    const opt = {
      book: b.book || null, period: b.period || null, ruleId: b.ruleId || null,
      ids: Array.isArray(b.ids) && b.ids.length ? b.ids : null,
    };
    const hit = collect(db, opt);
    if (b.apply !== true) return { dryRun: true, ...hit, updated: 0, logs: 0 };
    if (!hit.total) return { dryRun: false, ...hit, updated: 0, logs: 0, note: '当前没有命中规则的待关联凭证' };
    const ts = now();
    const operator = b.operator || 'web';
    const batchId = `exempt-${ts}`;
    const batchSummary = { label: '按规则免流程', total: hit.total, rules: hit.rules.map(g => `${g.label}×${g.count}`) };
    const w = withWriteTx(wdb => {
      let updated = 0; let logs = 0;
      const upd = wdb.prepare(`UPDATE ncc_voucher SET oa_exempt=1, oa_exempt_note=?, oa_exempt_by=?, oa_exempt_at=?, updated_at=?
        WHERE id=? AND IFNULL(oa_exempt,0)=0 AND vanished_at IS NULL`);
      const batchIds = [];
      for (const g of hit.rules) {
        const by = `rule:${g.id}`;
        const note = `规则：${g.label}`.slice(0, 200);
        for (const v of g.vouchers) {
          const r = upd.run(note, by, ts, ts, v.id);
          if (!Number(r.changes || 0)) continue;
          updated++; batchIds.push(v.id);
          logOperation(wdb, {
            operationType: 'voucher_oa_exempt', objectType: 'voucher', objectId: v.id,
            before: { oa_exempt: 0, note: null },
            after: { oa_exempt: 1, note, byRule: g.id },
            operator, batchId, batchSummary,
          });
          logs++;
        }
      }
      logOperation(wdb, {
        operationType: 'voucher_oa_exempt_batch', objectType: 'voucher_batch', objectId: `rule-batch:${ts}`,
        before: null,
        after: { updated, ids: batchIds.slice(0, 500), rules: hit.rules.map(g => ({ id: g.id, label: g.label, count: g.count })) },
        operator, batchId, batchSummary,
      });
      logs++;
      return { updated, logs };
    });
    return { dryRun: false, ...hit, ...w, note: `已按规则批量声明「本凭证无流程」${w.updated} 张（命中 ${hit.rules.length} 条规则）` };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/**
 * POST /api/vouchers/oa-exempt/rule-undo
 * body: { ruleId: string, apply?: boolean, operator? }
 */
function undoByRule({ body } = {}) {
  const b = body || {};
  const ruleId = String(b.ruleId || '').trim();
  if (!ruleId) throw err('PARAM_INVALID', '请指定要撤销的规则 id');
  const db = dbm.open(cfg());
  try {
    const rows = db.prepare('SELECT id, oa_exempt_note FROM ncc_voucher WHERE oa_exempt=1 AND oa_exempt_by=?').all(`rule:${ruleId}`);
    if (b.apply !== true) return { dryRun: true, ruleId, count: rows.length, ids: rows.map(r => r.id) };
    if (!rows.length) return { dryRun: false, ruleId, count: 0, updated: 0, note: '这条规则没有批量声明过的凭证' };
    const ts = now();
    const operator = b.operator || 'web';
    const w = withWriteTx(wdb => {
      const upd = wdb.prepare(`UPDATE ncc_voucher SET oa_exempt=0, oa_exempt_note=NULL, oa_exempt_by=NULL, oa_exempt_at=NULL, updated_at=?
        WHERE id=? AND oa_exempt=1 AND oa_exempt_by=?`);
      let updated = 0;
      for (const r of rows) {
        const x = upd.run(ts, r.id, `rule:${ruleId}`);
        if (!Number(x.changes || 0)) continue;
        updated++;
        logOperation(wdb, {
          operationType: 'voucher_oa_exempt_undo', objectType: 'voucher', objectId: r.id,
          before: { oa_exempt: 1, note: r.oa_exempt_note }, after: { oa_exempt: 0, byRule: ruleId }, operator,
        });
      }
      logOperation(wdb, {
        operationType: 'voucher_oa_exempt_batch_undo', objectType: 'voucher_batch', objectId: `rule-undo:${ruleId}:${ts}`,
        before: null, after: { ruleId, updated }, operator,
      });
      return { updated };
    });
    return { dryRun: false, ruleId, count: rows.length, ...w, note: `已撤销规则「${ruleId}」批量声明的无流程 ${w.updated} 张` };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

module.exports = { suggestions, batchExempt, undoByRule, loadRules, collect, VERSION, RULES_FILE };
