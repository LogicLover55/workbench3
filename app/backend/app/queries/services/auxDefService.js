'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 科目「辅助核算设置」——写凭证前必须满足的辅助项（NCC 报 10023 的根因就在这）。
 *
 * 2026-11-16 事故：ERP-ID0059（劳务分包结算）写入报
 *   `总账凭证内部错误号[10023]，辅助核算类型与科目的设置不符，请重新录入辅助核算。第3条分录`
 * 第 3 条是贷方 22020201 应付账款\劳务费\结算额。该科目在 NCC 里配了**两种**辅助
 * （客商 + 班组），我们只传了客商，于是被拒。历史凭证里 22020201 确实挂着「客商：X / 班组：未确认」。
 *
 * 以前的困境：科目要挂哪几种辅助只能靠历史凭证反推 —— 「第一次用的科目」没有历史，必然踩坑。
 * 现在直接问 NCC：`/nccloud/gl/voucher/queryAssItem.do?pk_accasoa=<科目PK>` 返回该科目的辅助项定义，
 * 结果缓存进 `ncc_ref`（ref_type='auxdef'），**任何新科目第一次用都能提前知道要挂什么**。
 *
 * 对外：
 *   requireFor(book, code)   → ['counterparty','team']（查不到定义时返回 []，不阻断）
 *   fill(book, lines, docs)  → 按定义补齐可自动推断的辅助（班组从单据标题取），返回 {lines, filled, missing}
 *   labelOf(kind)            → 中文名
 */
const fs = require('../support/fs');
const path = require('node:path');
const { get, run } = require('../support/db');
const refs = require('./refService');

const { V21_TOOLS } = require('../support/paths');
const TOOL = path.join(V21_TOOLS, 'ncc_aux_lookup.js');
/**
 * 辅助核算项编码 → 我们的 kind
 *   0004 客商 / bz 自定义档案「班组」/ 0002 人员档案 / **0010 项目**
 * 0010 是 2026-11-17 加的：11220307「应收账款\已收工作量款\代付款」之类配了「项目+客商」两种辅助，
 * 以前只认客商，于是「项目」掉进 unknown 分支，报「系统还不支持自动填，请到 NCC 手工处理」，
 * 用户改一次科目就卡一次。项目在四本账簿里都是固定的一个（账簿=项目），完全能自动带。
 */
const KIND_BY_CODE = { '0004': 'counterparty', bz: 'team', '0002': 'person', '0010': 'project' };
const LABEL = { counterparty: '客商', team: '班组', person: '人员', project: '项目' };
const TTL_MS = 7 * 24 * 3600 * 1000;

const memo = new Map();   // 'book|code' -> {items, at}
const missAt = new Map(); // 查询失败（会话/网络）不反复打，60 秒

function labelOf(kind) { return LABEL[kind] || kind; }

/** 读缓存（ncc_ref.ref_type='auxdef'）。返回 {items, at} 或 null */
function fromDb(book, code) {
  const r = get("SELECT payload_json, updated_at FROM ncc_ref WHERE ref_type='auxdef' AND book=? AND code=?", [book, code]);
  if (!r || !r.payload_json) return null;
  try {
    const items = JSON.parse(r.payload_json);
    if (!Array.isArray(items)) return null;
    return { items, at: Date.parse(String(r.updated_at || '').replace(' ', 'T')) || 0 };
  } catch (e) { return null; }
}

function save(book, code, items, pk) {
  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const json = JSON.stringify(items);
  const row = get("SELECT id FROM ncc_ref WHERE ref_type='auxdef' AND book=? AND code=?", [book, code]);
  if (row) run('UPDATE ncc_ref SET payload_json=?, updated_at=?, pk=? WHERE id=?', [json, ts, pk || row.pk || code, row.id]);
  else {
    // pk 不能为空（ncc_ref.pk NOT NULL）：存科目 PK，方便反查
    run(`INSERT INTO ncc_ref (ref_type, book, pk, code, name, path, payload_json, updated_at)
         VALUES ('auxdef',?,?,?,?,?,?,?)`, [book, pk || '', code, code, null, json, ts]);
  }
}

/** 现查 NCC（子进程桥，保持同步语义） */
function live(book, code) {
  const key = book + '|' + code;
  const dbg = process.env.WB_AUX_DEBUG ? (m) => process.stderr.write('[auxDef] ' + m + '\n') : () => {};
  const last = missAt.get(key);
  if (last && Date.now() - last < 60000) { dbg('skip: 60s 内失败过'); return null; }
  if (!fs.existsSync(TOOL)) { dbg('找不到 ' + TOOL); return null; }
  const res = require('../support/deny').child_process.spawnSync(process.execPath, [TOOL, book, String(code)],
    { encoding: 'utf8', timeout: 25000, windowsHide: true });
  if (res.status !== 0 || !res.stdout) { dbg('子进程失败 status=' + res.status + ' err=' + String(res.stderr || '').slice(-120)); missAt.set(key, Date.now()); return null; }
  try {
    const out = JSON.parse(String(res.stdout).trim().split('\n').pop());
    if (!out || !out.ok || !Array.isArray(out.items)) {
      dbg('返回不可用：' + String(res.stdout).trim().slice(0, 160));
      missAt.set(key, Date.now()); return null;
    }
    save(book, code, out.items, out.pk);
    memo.set(key, { items: out.items, at: Date.now() });
    missAt.delete(key);
    return out.items;
  } catch (e) {
    dbg('解析失败：' + e.message + ' | raw=' + String(res.stdout).trim().slice(0, 120));
    missAt.set(key, Date.now()); return null;
  }
}

/**
 * 该科目在 NCC 里配了哪几种辅助核算。
 * @returns {string[]} kind 数组（counterparty/person/team，未知编码原样返回 'aux:xxxx'）
 */
function itemsFor(book, code) {
  const key = book + '|' + String(code);
  if (process.env.WB_AUX_DEBUG) process.stderr.write('[auxDef] itemsFor ' + key + '\n');
  const m = memo.get(key);
  if (m && Date.now() - m.at < TTL_MS) return m.items;
  const c = fromDb(book, code);
  if (process.env.WB_AUX_DEBUG) process.stderr.write('[auxDef] cache=' + (c ? c.items.length : 'null') + '\n');
  if (c && Date.now() - c.at < TTL_MS) { memo.set(key, c); return c.items; }
  const items = live(book, code);
  if (items) return items;
  // 现查不动（会话过期/没网）→ 退回旧缓存，别把「查不到」当成「不用挂辅助」
  if (c) { memo.set(key, c); return c.items; }
  return [];
}

/** 需要挂的 kind 列表 */
function requireFor(book, code) {
  return itemsFor(book, code).map(x => KIND_BY_CODE[x.code] || ('aux:' + x.code));
}

/** 只保留 NCC 真配了的辅助项（用于给前端/提示） */
function defsOf(book, code) {
  return itemsFor(book, code).map(x => ({ code: x.code, name: x.name, kind: KIND_BY_CODE[x.code] || ('aux:' + x.code) }));
}

/** 单据里的班组：标题格式 `<流程>-<项目>-<班组>-<供应商>-<金额>-<时间>` */
function teamFromDoc(doc) {
  const t = String((doc && doc.title) || '');
  const parts = t.split('-').map(s => s.trim());
  const cp = String((doc && doc.counterparty) || '').trim();
  if (cp) {
    const i = parts.indexOf(cp);
    if (i > 0 && parts[i - 1]) return parts[i - 1];
  }
  const m = t.match(/(未确认|未确定)/);
  if (m) return m[1];
  return '未确认';
}

/**
 * 按科目定义补齐辅助核算。
 * 只补**能推断**的：班组→单据标题、人员→报销人、项目→账簿（一账簿一项目）；
 * 客商推断不出，留给校验阻断。
 * @returns {{lines:Array, filled:Array<{line:number,subjectCode:string,kind:string,value:string}>, missing:Array}}
 */
function fill(book, lines, docs) {
  const filled = [];
  const missing = [];
  const doc = (docs && docs[0]) || null;
  const out = (lines || []).map((l, i) => {
    const need = requireFor(book, l.subjectCode);
    if (!need.length) return l;
    const aux = Object.assign({}, l.aux || {});
    for (const kind of need) {
      if (kind.startsWith('aux:')) {
        missing.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, name: kind.slice(4), unknown: true });
        continue;
      }
      if (aux[kind]) continue;
      if (kind === 'team') {
        const v = teamFromDoc(doc);
        if (v) { aux[kind] = v; filled.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, value: v }); }
        else missing.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, name: labelOf(kind) });
      } else if (kind === 'project') {
        // 账簿 = 项目：松岭/竹溪/梅园/枫林各一个项目档案，不需要人填（名称来源见 refs.projectNameOf）
        const v = refs.projectNameOf(book);
        if (v) { aux[kind] = v; filled.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, value: v }); }
        else missing.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, name: labelOf(kind) });
      } else if (kind === 'person' && doc && doc.applicant) {
        aux[kind] = doc.applicant;
        filled.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, value: doc.applicant });
      } else {
        missing.push({ line: i + 1, subjectCode: String(l.subjectCode), kind, name: labelOf(kind) });
      }
    }
    return Object.assign({}, l, { aux });
  });
  return { lines: out, filled, missing };
}

module.exports = { requireFor, defsOf, fill, teamFromDoc, labelOf, itemsFor, TTL_MS };
