'use strict';
const { needArr, needObj, needStr } = require('./_kit');

// 合并草稿和绑定都同时归到主单、从单，同一行内重复的单据只计一次。
function oaIdsOf(row) {
  const ids = new Set();
  const add = value => {
    if (typeof value !== 'number' && typeof value !== 'string') return;
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  };
  add(row.oa_id);
  try {
    const merged = JSON.parse(row.oa_ids || '[]');
    if (Array.isArray(merged)) merged.forEach(add);
  } catch (e) { /* 合并数据损坏时仍保留主单 */ }
  return ids;
}

/** 历史最高阶段用于原有绑定和金额判断，补票后新开的草稿另行选择。 */
function indexDrafts(draftRows, bindRows, R) {
  const ranks = needObj(R, 'status.draftRank', 'status.json');
  const cancelled = needStr(R, 'status.draftCancelledStatus', 'status.json');
  const active = new Set(needArr(R, 'status.draftPendingStatuses', 'status.json'));
  active.add(needStr(R, 'status.draftExportedStatus', 'status.json'));
  const draftByOa = new Map(), activeByOa = new Map(), counts = new Map();
  const rank = row => Object.hasOwn(ranks, row.status) ? ranks[row.status] : 0;
  function keepBest(map, id, row) {
    const previous = map.get(id);
    // 仅更高优先级可替换。同分沿用先读到的记录，两个入口都按草稿 id 升序读。
    if (!previous || rank(row) > rank(previous)) map.set(id, row);
  }
  for (const row of draftRows) {
    for (const id of oaIdsOf(row)) {
      keepBest(draftByOa, id, row);
      if (active.has(row.status)) keepBest(activeByOa, id, row);
    }
  }
  for (const row of bindRows) {
    for (const id of oaIdsOf(row)) counts.set(id, (counts.get(id) || 0) + 1);
  }
  function forOa(id) {
    return {
      hasDraft: draftByOa.has(id), draftStatus: draftByOa.get(id)?.status ?? null,
      activeDraftStatus: activeByOa.get(id)?.status ?? null, boundCount: counts.get(id) || 0,
    };
  }
  return { draftByOa, forOa, isCancelled: row => row.status === cancelled };
}

module.exports = { indexDrafts };
