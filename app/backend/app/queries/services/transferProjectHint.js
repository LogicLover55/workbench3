'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 转账通知单（ZZTZD）的项目归属 —— 从「待发转账」批次明细反查（2026-11-12 用户第 2 条）
 *
 * 为什么需要这个反查：
 *   转账通知单标题只写「转账通知单(项目负责人48544.00元-2026-11-10 16:47)」，不含项目名；
 *   项目只能从 OA 详情页的「填制单位 / 往来单位」或表单「项目名称」判。而这两份缓存
 *   （v1 的 oa_units.json / oa_form.json）是抓 10 月那批单据留下的，11 月新发起的单
 *   fdId 一条都没有 —— 于是 resolveProject 三步全空，单据被判「项目不明」丢进待判池。
 *
 * 其实项目一直是确定的：这些转账通知单都是工作台自己在「待发转账」里发起填单的，
 * transfer_batch_item.draft_no 存的就是 OA 的 fdId（发起时 fill.js 回填），
 * 同一行上 project 就是当时按项目分的账簿。用 fdId 反查最准，也不用碰 OA。
 */
const { get, all } = require('../support/db');
const cfgMod = require('../support/config');

const CHUNK = 400;   // SQLite 变量上限 999，分批查

/** fdId（= transfer_batch_item.draft_no）→ 账簿 key；查不到返回 null
 *  注意：批次明细里存的是**项目 key**（枫林是 proj_e43，账簿是 proj_d），
 *  必须过 cfgMod.bookOfProject 归一，否则枫林的单会被判成「不在范围」。 */
function projectOfFdId(fdId) {
  const id = String(fdId || '').trim();
  if (!id) return null;
  const r = get(`SELECT project FROM transfer_batch_item
    WHERE draft_no=? AND IFNULL(project,'')<>'' ORDER BY id DESC LIMIT 1`, [id]);
  return r ? cfgMod.bookOfProject(r.project) : null;
}

/** 批量：Map<fdId, 账簿 key>，只放能查到且在范围内的（同步/待判池一次查完，别逐单打库） */
function projectHintsOf(fdIds) {
  const ids = [...new Set((fdIds || []).map(x => String(x || '').trim()).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const rows = all(`SELECT draft_no, project FROM transfer_batch_item
      WHERE IFNULL(project,'')<>'' AND draft_no IN (${part.map(() => '?').join(',')})
      ORDER BY id`, part);
    for (const r of rows) {
      const book = cfgMod.bookOfProject(r.project);
      if (book) out.set(String(r.draft_no), book);   // 后写覆盖：取最新一行
    }
  }
  return out;
}

module.exports = { projectOfFdId, projectHintsOf };
