'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 辅助核算档案体检（2026-11-16 用户要求：「遇到问题要把这一类问题一起解决，不是发一个单据解决一个」）
 *
 * 为什么需要：写凭证时才发现「客商/人员在 NCC 查不到」，只能一单一张地试，试完一张换下一张，
 * 同样的坑反复踩。档案本身是**会计期间内相对稳定**的东西，完全可以一次性盘出来。
 *
 * 做法：把还没写入的草稿里用到的全部辅助值（客商 / 人员 / 班组）去重，
 * 逐个问 NCC（走 refService 的现查 + 缓存），分成四类：
 *   ok        —— 精确同名，能挂
 *   no_exact  —— NCC 只有近似，candidates 带候选，点一下就能改名
 *   not_found —— NCC 真没有，需要先建档
 *   session   —— 会话过期，刷新后重跑
 *   另：班组（bz 自定义档案）目前 NCC 参照接口打不通（DefdocGridRef 一律返空），
 *       只能核对本地缓存 —— 标 local_only / unknown，不误报成「档案不存在」。
 *
 * 只读：不改草稿、不写 NCC。
 */
const { all } = require('../support/db');
const refs = require('./refService');
const { contextBook } = require('../../../domain/rules/bookScope');

const LABEL = { counterparty: '客商', person: '人员', team: '班组', project: '项目' };
const KINDS = ['counterparty', 'person', 'team', 'project'];

/**
 * 收集待写入草稿里用到的辅助值：Map<'book|kind|name', {book,kind,name,drafts[],subjects[]}>
 *
 * 2026-11-23 修：以前 key 不带 book，且 scan 里用一个固定账簿兜底，
 * 「全部账簿」（book 传空）时整批都被当成松岭去查 —— 梅园草稿里的「示例人员」根本不在扫描范围内，
 * 体检因此「抓不到」。现在每项带自己的账簿，按各自账簿的组织去查 NCC。
 */
function collect(opt = {}) {
  const book = opt.book || null;
  const rows = all(
    `SELECT draft_no, book, lines_json FROM voucher_draft
      WHERE status IN ('draft','exception','exported') ${book ? 'AND book=?' : ''}
      ORDER BY id DESC`,
    book ? [book] : [],
  );
  const map = new Map();
  for (const r of rows) {
    let lines = [];
    try { lines = JSON.parse(r.lines_json || '[]'); } catch (e) { lines = []; }
    for (const l of Array.isArray(lines) ? lines : []) {
      const a = (l && l.aux) || {};
      for (const k of KINDS) {
        const nm = String(a[k] || '').trim();
        if (!nm) continue;
        const key = (r.book || '') + '|' + k + '|' + nm;
        const it = map.get(key) || { book: r.book || null, kind: k, name: nm, drafts: [], subjects: [] };
        if (!it.drafts.includes(r.draft_no)) it.drafts.push(r.draft_no);
        const code = String((l && l.subjectCode) || '');
        if (code && !it.subjects.includes(code)) it.subjects.push(code);
        map.set(key, it);
      }
    }
  }
  return [...map.values()];
}

/**
 * @param {{book?:string, names?:Array<{kind:string,name:string}>, limit?:number}} opt
 * @returns {{items:Array, summary:{ok:number,no_exact:number,not_found:number,session:number,local_only:number,unknown:number}, scannedAt:string}}
 */
function scan(opt = {}) {
  const registry = require('../support/config').booksConfig();
  const named = Array.isArray(opt.names) && opt.names.length > 0;
  const selected = opt.book == null || opt.book === '' ? null : contextBook(registry, opt.book);
  if (opt.book != null && opt.book !== '' && !selected) {
    throw Object.assign(new Error('指定账簿未启用'), { code: 'PARAM_INVALID' });
  }
  let items = named
    ? opt.names.map(x => ({
      book: x.book == null || x.book === '' ? selected || contextBook(registry) : x.book,
      kind: x.kind, name: String(x.name || '').trim(), drafts: x.drafts || [], subjects: [],
    }))
    : collect({ ...opt, book: selected });
  // 「项目」辅助（0010）是簿级固定值：不管当前草稿用到没用到，都顺手验一次。
  // 竹溪那本 2026-11-17 实测在 NCC 项目档案里查不到（books.json 的名字与档案不符），
  // 等到某张单子用到项目辅助才发现就晚了。
  // book 为空（全部账簿）时，按本次扫到的草稿所属账簿逐本各验一次。
  const booksToCheck = selected
    ? [selected]
    : [...new Set(items.map(x => x.book).filter(Boolean))];
  for (const bk of booksToCheck) {
    if (contextBook(registry, bk) !== bk || items.some(x => x.kind === 'project' && x.book === bk)) continue;
    const pn = refs.projectNameOf(bk);
    if (pn) items = items.concat([{ book: bk, kind: 'project', name: pn, drafts: ['（账簿默认）'], subjects: [] }]);
  }
  const limit = Number(opt.limit) > 0 ? Number(opt.limit) : 80;
  const truncated = items.length > limit;
  if (truncated) items = items.slice(0, limit);

  const out = [];
  for (const it of items) {
    // 每项用自己的账簿查（人员/客商参照按业务单元做数据权限过滤，用错账簿的组织会 0 条）
    const book = it.book;
    const row = {
      book, kind: it.kind, kindLabel: LABEL[it.kind] || it.kind, name: it.name,
      drafts: it.drafts || [], subjects: it.subjects || [], status: 'ok', candidates: [], hit: null, note: '',
    };
    // 账簿缺失的历史草稿不借用其他组织的档案。只有手工列名且未指定账簿时才使用查询默认值。
    if (!book || contextBook(registry, book) !== book || (selected && selected !== book)) {
      row.status = 'unknown';
      row.note = '账簿缺失、未启用或与查询范围不一致，已跳过档案查询';
      out.push(row);
      continue;
    }
    if (it.kind === 'team') {
      // 班组是 NCC 自定义档案（defdoc），参照接口目前拿不到数据（试了 DefdocGridRef/UserdefGridRef 都返空），
      // 只能看本地缓存里有没有 —— 有就是之前成功挂过，没有也不代表档案不存在，别误报。
      const local = refs.auxPayload(book, 'team', it.name, { live: false });
      if (local) { row.status = 'ok'; row.hit = { name: local.m_checkvaluename, code: local.m_checkvaluecode || '', pk: local.m_pk_checkvalue || '' }; row.note = '本地缓存'; }
      else { row.status = 'unknown'; row.note = '班组档案暂无法现查（NCC 自定义档案参照接口未打通），请到 NCC 里确认名字'; }
      out.push(row);
      continue;
    }
    const r = refs.auxResolve(book, it.kind, it.name, { live: true });
    if (r.payload) {
      row.status = 'ok';
      row.hit = { name: r.payload.m_checkvaluename, code: r.payload.m_checkvaluecode || '', pk: r.payload.m_pk_checkvalue || '' };
      row.note = r.source === 'cache' ? '本地缓存命中' : '现查命中';
    } else {
      const code = (r.error && r.error.code) || 'NCC_API';
      row.message = (r.error && r.error.message) || '';
      row.candidates = (r.error && r.error.candidates) || [];
      if (code === 'NCC_SESSION') row.status = 'session';
      else if (code === 'NCC_NO_EXACT') row.status = 'no_exact';
      else if (code === 'NCC_NO_RESULT') row.status = 'not_found';
      else row.status = 'session';   // 接口报错：多半也是会话/网络，按会话处理让用户先刷新
    }
    out.push(row);
  }

  // 排序：要处理的排前面
  const rank = { not_found: 0, no_exact: 1, session: 2, unknown: 3, ok: 4 };
  out.sort((a, b) => (rank[a.status] - rank[b.status]) || a.name.localeCompare(b.name, 'zh'));

  const summary = { ok: 0, no_exact: 0, not_found: 0, session: 0, unknown: 0 };
  for (const x of out) summary[x.status] = (summary[x.status] || 0) + 1;
  return {
    items: out,
    summary,
    truncated,
    total: out.length,
    scannedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
}

module.exports = { scan, collect, LABEL };
