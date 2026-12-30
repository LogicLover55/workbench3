'use strict';

// 首屏只刷新缓存。滚动拉取只能沿用已入库的完整扫描，不能从文件修改时间推断。
const { createHash } = require('node:crypto');
const DAY_MS = 86400000;

function snapshotId(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function validateSnapshot(snapshot, previous, merge) {
  if (!Array.isArray(snapshot?.rows) || !snapshot.rows.length) throw new Error('OA 快照缺少有效 rows');
  const ids = new Set();
  for (const row of snapshot.rows) {
    const id = String(row?.fdId ?? '').trim();
    if (!id) throw new Error('OA 快照中有记录缺少 fdId，请检查分页');
    // 同流程可以同时列在我创建的和我审批的两个列表。
    const key = JSON.stringify([row.mydoc || '', id]);
    if (ids.has(key)) throw new Error('OA 同一列表出现重复 fdId，请检查翻页或快照合并');
    ids.add(key);
  }
  if (merge && Array.isArray(previous?.rows)) {
    const merged = new Set(snapshot.rows.map(r => String(r.fdId).trim()));
    if (previous.rows.some(r => !merged.has(String(r?.fdId ?? '').trim()))) {
      throw new Error('OA 增量快照缺少原有流程，请全量同步');
    }
  }
  return snapshotId(snapshot);
}

function sinceDate(db, snapshot, maxDays, now = Date.now()) {
  if (!snapshot?.rows?.length) return null;
  // 按开始顺序反查到最近一次全量。遇到未知来源、失败或未完成批次，一律回退全量。
  const runs = db.prepare(`SELECT started_at, status, detail_json FROM fetch_run
    WHERE source_system='oa' AND fetch_type='done_list' ORDER BY id DESC`).iterate();
  let lastScan;
  let latest = true;
  for (const row of runs) {
    if (row.status !== 'ok') return null;
    const time = Date.parse(String(row.started_at).replace(' ', 'T'));
    if (!Number.isFinite(time) || time > now || now - time > maxDays * DAY_MS) return null;
    let detail;
    try { detail = JSON.parse(row.detail_json); } catch (_) { return null; }
    if (!detail?.snapshotId || (latest && detail.snapshotId !== snapshotId(snapshot))) return null;
    latest = false;
    if (detail.mode === 'incremental') continue;
    if (detail.mode !== 'since' && detail.mode !== 'full') return null;
    lastScan ??= time;
    if (detail.mode === 'full') {
      const d = new Date(lastScan);
      d.setDate(d.getDate() - 2);
      const pad = n => String(n).padStart(2, '0');
      return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
    }
  }
  return null;
}

module.exports = { validateSnapshot, sinceDate };
