'use strict';
/**
 * 操作记录 / 草稿模板改进榜 / 重复操作提示（2026-12-21 B3 / B5 / C3）
 * 只读查询 operation_log：按批聚合（B5）、按月汇总草稿被改字段（B3）、按周找重复操作（C3）。
 */
const { rt } = require('./_runtime');

function parse(s, dft) { try { return s ? JSON.parse(s) : dft; } catch (e) { return dft; } }

function readRows(db, sql, args) {
  try { return db.prepare(sql).all(...(args || [])); } catch (e) {
    // 极旧库缺 batch_id/batch_summary 列时退回基础列
    const basic = sql
      .replace(/,\s*batch_id\s*,\s*batch_summary/, '')
      .replace(/batch_id\s*,\s*/g, '')
      .replace(/,\s*batch_summary/g, '');
    return db.prepare(basic).all(...(args || []));
  }
}

/** 最近操作记录：逐条 + 按 batch_id 聚合的批次（一次批量 = 1 条主日志 + 明细） */
function recent(q = {}) {
  const db = rt().db;
  const limit = Math.min(300, Math.max(1, Number(q.limit) || 100));
  const rows = readRows(db,
    `SELECT id, operation_type, object_type, object_id, before_json, after_json, operator, operated_at,
            batch_id, batch_summary
       FROM operation_log ORDER BY id DESC LIMIT ?`, [limit]);
  const items = rows.map(r => ({
    id: r.id,
    operationType: r.operation_type,
    objectType: r.object_type,
    objectId: r.object_id,
    operator: r.operator,
    operatedAt: r.operated_at,
    batchId: r.batch_id || null,
    batchSummary: parse(r.batch_summary, null),
    before: parse(r.before_json, null),
    after: parse(r.after_json, null),
  }));
  const bmap = new Map();
  const batches = [];
  for (const it of items) {
    if (!it.batchId) continue;
    let b = bmap.get(it.batchId);
    if (!b) {
      b = { batchId: it.batchId, summary: it.batchSummary || null, count: 0, operatedAt: it.operatedAt, items: [] };
      bmap.set(it.batchId, b);
      batches.push(b);
    }
    b.items.push(it);
    b.count += 1;
    if (!b.summary && it.batchSummary) b.summary = it.batchSummary;
  }
  return {
    items, total: items.length, batches,
    note: '按时间倒序；同一批次（batchId 相同）的明细会归在一起，批次主日志在 batchSummary 里。',
  };
}

const FIELD_SUGGESTION = {
  '科目/方向': '草稿科目/方向被改得最多：核对对应单据类型的科目映射或模板变体',
  '金额': '金额被改得最多：检查取数口径（票面金额 / 单据金额 / 分税额）是否与预期一致',
  '分录摘要': '分录摘要被改得最多：模板拼接的摘要可能与实际业务说法不一致',
  '表头摘要': '表头摘要被改得最多：检查表头摘要生成规则（合并凭证尤其明显）',
  '辅助核算': '辅助核算被改得最多：检查默认辅助（项目/班组/人员/客商）补齐规则',
  '现金流项目': '现金流项目被改得最多：检查现金流自动归类规则',
  '凭证日期': '凭证日期被改得最多：检查默认日期取值（生成当天 vs 单据日期）',
  '附单据数': '附单据数被改得最多：检查默认附件张数取数',
  '分录行数': '分录行数被增删：检查模板是否漏行或多了可合并的行',
};

/** B3 模板改进榜：近 N 天草稿保存记录里，哪些字段 / 哪类模板最常被手改 */
function draftImprovement(q = {}) {
  const db = rt().db;
  const days = Math.min(180, Math.max(1, Number(q.days) || 30));
  let rows = [];
  try {
    rows = db.prepare(`SELECT object_id, after_json, operated_at FROM operation_log
      WHERE operation_type='draft.save' AND operated_at >= datetime('now','localtime', '-' || ? || ' days')`).all(days);
  } catch (e) { rows = []; }
  const fieldCount = {};
  const tplCount = {};
  const drafts = new Set();
  let withChanged = 0;
  for (const r of rows) {
    drafts.add(String(r.object_id));
    const a = parse(r.after_json, {}) || {};
    const ch = Array.isArray(a.changed) ? a.changed : [];
    if (ch.length) withChanged += 1;
    for (const f of ch) fieldCount[f] = (fieldCount[f] || 0) + 1;
    const tpl = String(a.sourceType || a.templateVersion || '未知模板');
    if (ch.length) tplCount[tpl] = (tplCount[tpl] || 0) + 1;
  }
  const fields = Object.keys(fieldCount).map(k => ({ field: k, count: fieldCount[k], suggestion: FIELD_SUGGESTION[k] || '' }))
    .sort((a, b) => b.count - a.count);
  const templates = Object.keys(tplCount).map(k => ({ template: k, count: tplCount[k] }))
    .sort((a, b) => b.count - a.count);
  return {
    days, saveCount: rows.length, editedDrafts: drafts.size, withChanged,
    fields, templates,
    note: withChanged < rows.length
      ? '早期保存日志未记录改动字段，仅统计 2026-12-21 之后带字段差异的保存记录。'
      : '按保存时对比前后内容得到的被改字段统计；建议逐条核对后再改模板配置。',
  };
}

const REPEAT_SUGGESTION = {
  'draft.save': '草稿反复手工保存：看「模板改进榜」，把最常改的字段回写到模板或摘要规则',
  'invoice_buyer_tax_fill': '购买方税号补全重复出现：已支持按名称分组批量补全 + 新票自动带出，可检查是否还有未学习到的名称',
  'voucher_oa_exempt': '无流程声明重复出现：可把这类固定摘要加入免流程规则表（config/rules/oa-exempt-rules.json）',
  'voucher.oa_exempt': '无流程声明重复出现：可把这类固定摘要加入免流程规则表（config/rules/oa-exempt-rules.json）',
  'voucher.refresh_lines': '凭证分录刷新重复出现：可考虑在每日同步后自动刷新，或固定批量操作',
  'invoice_fill_parties': '发票购销方补全重复出现：可考虑并入同步后自动采集',
  'import_form_fields': '表单字段导入重复出现：可考虑做成固定模板',
  'draft.generate': '草稿生成重复出现：可考虑合并成批量生成',
  'draft.write': '凭证写入重复出现：可考虑用一键闭环批量写入',
};

/** C3 重复操作提示：近 N 天同一操作 ≥5 次 → 提示可规则化 / 模板化 / 批量化 */
function repetition(q = {}) {
  const db = rt().db;
  const days = Math.min(30, Math.max(1, Number(q.days) || 7));
  let rows = [];
  try {
    rows = db.prepare(`SELECT operation_type, object_type, COUNT(*) c, MAX(operated_at) last_at
      FROM operation_log WHERE operated_at >= datetime('now','localtime', '-' || ? || ' days')
      GROUP BY operation_type, object_type HAVING c >= 5 ORDER BY c DESC LIMIT 20`).all(days);
  } catch (e) { rows = []; }
  const hints = rows.map(r => ({
    operationType: r.operation_type,
    objectType: r.object_type,
    count: Number(r.c || 0),
    lastAt: r.last_at || null,
    suggestion: REPEAT_SUGGESTION[r.operation_type] || '同一操作一周内重复出现，考虑做成批量操作、规则或模板',
  }));
  return { days, hints, note: '同一操作类型一周内出现 ≥5 次即提示；只是建议，不会自动改配置。' };
}

module.exports = { recent, draftImprovement, repetition };
