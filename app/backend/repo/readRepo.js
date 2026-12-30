'use strict';
/**
 * 3.0 只读仓储（P3）
 *
 * 约束（违反即抛错，不兜底）：
 *   1. 只接受单条 SELECT / WITH 语句；任何写语句（INSERT/UPDATE/DELETE/REPLACE/CREATE/DROP/ALTER/ATTACH/PRAGMA 写）一律拒绝；
 *   2. 表位置（FROM / JOIN / 逗号连接）只允许 v3_ 视图、CTE 名、sqlite_master 与表值函数——不得直接读 2.1 基础表；
 *   3. 参数一律绑定（? 占位），本层不做字符串拼值。
 *
 * rewrite()：把 2.1 SQL 的基础表名机械映射到 v3_ 视图（只读移植层 legacy/ 使用；3.0 原生查询直接写视图名）。
 * 凭证类表映射到 *_active 视图（统一过滤 vanished_at IS NULL）。
 */

/** 2.1 基础表 → 3.0 视图（db/migrations/0002_read_views.sql） */
const VIEW_OF = Object.freeze({
  ncc_voucher: 'v3_ncc_voucher_active',
  ncc_voucher_line: 'v3_ncc_voucher_line_active',
  oa_voucher_relation: 'v3_oa_voucher_relation_active',
  invoice_voucher_relation: 'v3_invoice_voucher_relation_active',
  voucher_bind: 'v3_voucher_bind_active',
  schema_migration: 'v3_v21_schema_migration',
  oa_document: 'v3_oa_document', oa_document_field: 'v3_oa_document_field', oa_attachment: 'v3_oa_attachment',
  oa_invoice_relation: 'v3_oa_invoice_relation', oa_status_history: 'v3_oa_status_history', oa_pending_decision: 'v3_oa_pending_decision',
  invoice: 'v3_invoice', invoice_file: 'v3_invoice_file', invoice_handover: 'v3_invoice_handover', deduction_check: 'v3_deduction_check',
  yishui_invoice: 'v3_yishui_invoice', yishui_invoice_line: 'v3_yishui_invoice_line', yishui_sales_line: 'v3_yishui_sales_line',
  yishui_cost_line: 'v3_yishui_cost_line', yishui_cost_subject: 'v3_yishui_cost_subject',
  ncc_book: 'v3_ncc_book', ncc_ref: 'v3_ncc_ref', ncc_balance: 'v3_ncc_balance', ncc_balance_aux: 'v3_ncc_balance_aux',
  ncc_voucher_history: 'v3_ncc_voucher_history', voucher_draft: 'v3_voucher_draft',
  manual_decision: 'v3_manual_decision', exception_item: 'v3_exception_item', operation_log: 'v3_operation_log',
  rule_execution_log: 'v3_rule_execution_log', writeback_log: 'v3_writeback_log', fetch_run: 'v3_fetch_run',
  raw_source_record: 'v3_raw_source_record', job_def: 'v3_job_def', job_run: 'v3_job_run',
  closing_check_state: 'v3_closing_check_state', closing_run: 'v3_closing_run',
  transfer_batch: 'v3_transfer_batch', transfer_batch_item: 'v3_transfer_batch_item',
  reserve_batch: 'v3_reserve_batch', reserve_batch_item: 'v3_reserve_batch_item',
});
const VIEWS = Object.freeze([...new Set(Object.values(VIEW_OF))]);
/**
 * 3.0 自有 v3_ 基础表（不是 2.1 视图，也不映射 2.1 基础表），只读查询可以直读。
 * 2026-12-10：v3_yishui_cost_id（迁移 0015）是易税费用类型树的 code→accountDetailCostId 权威镜像，
 *   不在 VIEW_OF 里，被守卫判「未登记的 v3_ 对象」→ 抛错 → 调用方 catch 降级成空表 →
 *   线上「按 code 取 ID」从未生效，「其他」三个同名节点永远推不出唯一 ID。
 *   新增 v3_ 自有表时必须登记到这里，否则线上读路径静默失效（只读测试若用直连 db 也测不出来）。
 */
// 2026-12-11：v3_subject_disabled（迁移 0017）是「设置页科目启用/禁用」的 3.0 自有表，
//   同理必须登记，否则查询被守卫判「未登记的 v3_ 对象」→ 抛错 → 调用方降级成空 → 禁用清单永远为空。
// 2026-12-22：v3_oa_document_subtable（迁移 0023）是 OA 表单子表落库（补助明细表等），
//   发票匹配读模型（app/queries/invoiceMatch.js）要按 oa_id 读它做 T0 多行逐行配对，必须登记。
const EXTRA_TABLES = Object.freeze(['v3_yishui_cost_id', 'v3_subject_disabled', 'v3_yishui_billing', 'v3_oa_document_subtable',
  // 2026-12-22 月结办理：期间状态/锁 + 各步结果（迁移 0024，只读流式查询需要）
  'v3_closing_period', 'v3_closing_step',
  // 2026-12-23 借款页签：发起台账（迁移 0025）
  'v3_oa_loan',
  // 2026-12-25 项目计息板块：项目借款计息表单据/明细（迁移 0026）
  'v3_oa_interest_doc', 'v3_oa_interest_row',
  // 2026-12-28 项目计息生成凭证：计息行 → 凭证草稿 关联（迁移 0028）
  'v3_oa_interest_voucher']);
const BASE_TABLES = new Set(Object.keys(VIEW_OF));
const ALLOWED_SYS = new Set(['sqlite_master', 'sqlite_schema']);

class ReadOnlyViolation extends Error {
  constructor(msg) { super(msg); this.name = 'ReadOnlyViolation'; this.code = 'READ_ONLY'; this.status = 403; }
}
class SqlGuardError extends Error {
  constructor(msg, sql) { super(`${msg}\nSQL: ${String(sql).slice(0, 400)}`); this.name = 'SqlGuardError'; this.code = 'INTERNAL'; }
}

const KW_STOP = new Set(['WHERE', 'GROUP', 'ORDER', 'LIMIT', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'ON', 'USING', 'WINDOW', 'JOIN',
  'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'NATURAL', 'SELECT', 'OFFSET', 'RETURNING']);
const NOT_ALIAS = new Set([...KW_STOP, 'AS', 'FROM', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'BY', 'DESC', 'ASC']);

/** 词法切分：保留原文片段，标出字符串 / 注释 / 标识符 / 符号 */
function lex(sql) {
  const s = String(sql); const out = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { let j = i; while (j < s.length && /\s/.test(s[j])) j++; out.push({ t: 'ws', v: s.slice(i, j) }); i = j; continue; }
    if (c === '-' && s[i + 1] === '-') { let j = s.indexOf('\n', i); if (j < 0) j = s.length; out.push({ t: 'ws', v: s.slice(i, j) }); i = j; continue; }
    if (c === '/' && s[i + 1] === '*') { let j = s.indexOf('*/', i + 2); j = j < 0 ? s.length : j + 2; out.push({ t: 'ws', v: s.slice(i, j) }); i = j; continue; }
    if (c === "'") { let j = i + 1; while (j < s.length) { if (s[j] === "'" && s[j + 1] === "'") { j += 2; continue; } if (s[j] === "'") break; j++; } out.push({ t: 'str', v: s.slice(i, j + 1) }); i = j + 1; continue; }
    if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c; let j = s.indexOf(close, i + 1); if (j < 0) j = s.length - 1;
      out.push({ t: 'id', v: s.slice(i, j + 1), name: s.slice(i + 1, j), quoted: true }); i = j + 1; continue;
    }
    if (/[A-Za-z_]/.test(c)) { let j = i; while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++; const v = s.slice(i, j); out.push({ t: 'id', v, name: v }); i = j; continue; }
    out.push({ t: 'sym', v: c }); i++;
  }
  return out;
}

const next = (toks, i) => { let j = i + 1; while (j < toks.length && toks[j].t === 'ws') j++; return j; };
const prev = (toks, i) => { let j = i - 1; while (j >= 0 && toks[j].t === 'ws') j--; return j; };

/**
 * 找出全部“表位置”的标识符下标（FROM/JOIN 之后，以及 FROM 列表里同层逗号之后；表值函数除外）
 * @returns {{idx:number[], ctes:Set<string>, head:string}}
 */
function tablePositions(toks) {
  const idx = []; const ctes = new Set(); let head = null;
  const firstId = toks.find(t => t.t === 'id'); head = firstId ? firstId.name.toUpperCase() : '';
  // CTE 名：WITH [RECURSIVE] name AS ( ... ), name2 AS (
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t !== 'id') continue;
    const up = t.name.toUpperCase();
    if (up === 'WITH' || (up === 'RECURSIVE' && toks[prev(toks, i)] && String(toks[prev(toks, i)].name || '').toUpperCase() === 'WITH')) continue;
    const n = next(toks, i);
    if (toks[n] && toks[n].t === 'id' && toks[n].name.toUpperCase() === 'AS') {
      const p = prev(toks, i);
      const pv = p >= 0 ? (toks[p].t === 'id' ? toks[p].name.toUpperCase() : toks[p].v) : '';
      const n2 = next(toks, n);
      if ((pv === 'WITH' || pv === 'RECURSIVE' || pv === ',') && toks[n2] && toks[n2].v === '(') ctes.add(t.name.toLowerCase());
    }
  }
  const stack = [{ inFrom: false }];
  let expectTable = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]; const top = stack[stack.length - 1];
    if (t.t === 'sym') {
      if (t.v === '(') { stack.push({ inFrom: false }); expectTable = false; continue; }
      if (t.v === ')') { if (stack.length > 1) stack.pop(); expectTable = false; continue; }
      if (t.v === ',' && top.inFrom) { expectTable = true; continue; }
      continue;
    }
    if (t.t !== 'id') continue;
    const up = t.quoted ? '' : t.name.toUpperCase();
    if (up === 'FROM') { top.inFrom = true; expectTable = true; continue; }
    if (up === 'JOIN') { top.inFrom = true; expectTable = true; continue; }
    if (KW_STOP.has(up) && up !== 'JOIN') { if (up !== 'LEFT' && up !== 'INNER' && up !== 'CROSS' && up !== 'OUTER' && up !== 'NATURAL' && up !== 'RIGHT' && up !== 'FULL') top.inFrom = false; expectTable = false; continue; }
    if (expectTable) {
      expectTable = false;
      const n = next(toks, i);
      if (toks[n] && toks[n].v === '(') continue;           // 表值函数 json_each(...) 等
      if (toks[n] && toks[n].v === '.') continue;           // schema.table（不支持，交给守卫拒绝）
      idx.push(i);
    }
  }
  return { idx, ctes, head };
}

function assertSingleRead(toks, sql) {
  const ids = toks.filter(t => t.t === 'id' && !t.quoted).map(t => t.name.toUpperCase());
  const head = ids[0] || '';
  if (head !== 'SELECT' && head !== 'WITH') throw new ReadOnlyViolation(`3.0 只读仓储只执行 SELECT/WITH，拒绝：${head || '(空)'} …`);
  const semi = toks.findIndex(t => t.t === 'sym' && t.v === ';');
  if (semi >= 0 && toks.slice(semi + 1).some(t => t.t !== 'ws' && !(t.t === 'sym' && t.v === ';'))) throw new ReadOnlyViolation('只读仓储拒绝多语句 SQL');
  const W = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'DROP', 'ALTER', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX', 'PRAGMA']);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t !== 'id' || t.quoted || !W.has(t.name.toUpperCase())) continue;
    const n = next(toks, i);
    if (toks[n] && toks[n].v === '(') continue;          // replace(...) 等同名标量函数
    // 只读语句里出现这些关键字（字符串外）即视为写或副作用语句
    throw new ReadOnlyViolation(`只读仓储拒绝含 ${t.name.toUpperCase()} 的语句`);
  }
  return head;
}

const _rwCache = new Map();
/** 2.1 SQL → 3.0 视图 SQL（表位置的基础表名替换为 v3_ 视图；无别名时补原名作别名，保持 table.col 写法可用） */
function rewrite(sql) {
  const hit = _rwCache.get(sql); if (hit) return hit;
  const toks = lex(sql);
  assertSingleRead(toks, sql);
  const { idx, ctes } = tablePositions(toks);
  for (const i of idx) {
    const t = toks[i]; const nm = t.name.toLowerCase();
    if (ctes.has(nm) || !BASE_TABLES.has(nm)) continue;
    const view = VIEW_OF[nm];
    const n = next(toks, i);
    const nt = toks[n];
    const hasAlias = nt && nt.t === 'id' && !NOT_ALIAS.has(nt.name.toUpperCase());
    const hasAs = nt && nt.t === 'id' && nt.name.toUpperCase() === 'AS';
    toks[i] = { t: 'id', v: (hasAlias || hasAs) ? view : `${view} AS ${t.name}`, name: view };
  }
  const out = toks.map(t => t.v).join('');
  _rwCache.set(sql, out);
  return out;
}

/** 守卫：表位置只允许 v3_ 视图 / CTE / sqlite_master */
const _guardCache = new Set();
function guard(sql) {
  if (_guardCache.has(sql)) return sql;
  const toks = lex(sql);
  assertSingleRead(toks, sql);
  const { idx, ctes } = tablePositions(toks);
  for (const i of idx) {
    const nm = toks[i].name.toLowerCase();
    if (ctes.has(nm) || ALLOWED_SYS.has(nm)) continue;
    if (!/^v3_/.test(nm)) throw new SqlGuardError(`读查询必须经 v3_ 视图，发现直接引用：${toks[i].name}`, sql);
    if (!VIEWS.includes(nm) && !EXTRA_TABLES.includes(nm) && !/^v3_(external_write|write_lease|schema_migration)$/.test(nm)) throw new SqlGuardError(`未登记的 v3_ 对象：${toks[i].name}`, sql);
  }
  _guardCache.add(sql);
  return sql;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db 只读连接（repo/db.js open）
 * @param {{mode?:'native'|'legacy'}} [opt] legacy = 先 rewrite 再 guard
 */
function create(db, opt = {}) {
  const legacy = opt.mode === 'legacy';
  const stmts = new Map();
  const stats = { queries: 0 };
  const prep = (sql) => {
    const s = legacy ? rewrite(sql) : sql;
    guard(s);
    let st = stmts.get(s);
    if (!st) { st = db.prepare(s); stmts.set(s, st); }
    return st;
  };
  const bind = (params) => (params == null ? [] : Array.isArray(params) ? params.map(v => (typeof v === 'boolean' ? (v ? 1 : 0) : v)) : [params]);
  return {
    db,
    stats,
    all(sql, params) { stats.queries++; return prep(sql).all(...bind(params)); },
    get(sql, params) { stats.queries++; return prep(sql).get(...bind(params)); },
    /** 库是否被他人改过（缓存失效依据；只读 PRAGMA，直接走连接，不经守卫） */
    dataVersion() { return db.prepare('PRAGMA data_version').get().data_version; },
    totalChanges() { return db.prepare('SELECT total_changes() AS n').get().n; },
  };
}

module.exports = { create, rewrite, guard, lex, VIEW_OF, VIEWS, BASE_TABLES, ReadOnlyViolation, SqlGuardError };
