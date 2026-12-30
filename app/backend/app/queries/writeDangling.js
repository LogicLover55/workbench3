'use strict';
/**
 * 悬挂写入清单（2026-12-20，阶段 0 · A3）
 *
 * 背景：v3_external_write 里状态为 writing / write_unknown 的记录，如果超过 2 分钟还没收尾，
 * 说明写入中途断了（进程被杀 / 超时 / 回读失败），没有任何页面能看到它们 —— 例如 id=103
 * （易税 collect，2026-12-09 09:17 起一直 writing，卡了 10 天）。
 *
 * 本模块只读：查 v3_external_write，给出「超过 2 分钟仍悬挂」的清单与已悬挂时长；
 * 核实动作由写入口层（resolveStuck）完成，不在这里写库。
 */
const { rt } = require('./_runtime');

const STALE_MINUTES = 2;

/** 'YYYY-MM-DD HH:MM:SS'（本地时间）→ 毫秒；解析不了返回 null */
function toMs(ts) {
  if (!ts) return null;
  const t = Date.parse(String(ts).trim().replace(' ', 'T'));
  return Number.isFinite(t) ? t : null;
}

const TARGET_LABEL = { yishui: '易税', ncc: 'NCC', oa: 'OA' };

/**
 * @param {{db?:object, nowMs?:number}} [opts]
 * @returns {{checkedAt:string, staleAfterMinutes:number, count:number, pendingCount:number, items:Array}}
 */
function dangling(opts = {}) {
  const db = opts.db || rt().db;
  const nowMs = opts.nowMs == null ? Date.now() : opts.nowMs;
  let rows = [];
  try {
    rows = db.prepare(
      "SELECT id, target, action, object_type, object_id, status, reason, created_at, updated_at, sent_at FROM v3_external_write WHERE status IN ('writing','write_unknown') ORDER BY id DESC"
    ).all();
  } catch (e) {
    rows = []; // 表不存在（极旧库/空库）时按"没有悬挂"处理，不拖垮首页
  }
  const items = [];
  for (const r of rows) {
    if (!r || r.id == null || !r.status) continue; // 兼容极简假库/异常行
    const ts = toMs(r.sent_at || r.updated_at || r.created_at);
    const ageMinutes = ts == null ? null : Math.max(0, Math.round((nowMs - ts) / 60000));
    const stale = ts == null ? true : (nowMs - ts) >= STALE_MINUTES * 60000;
    if (!stale) continue;
    items.push({
      id: r.id,
      target: r.target,
      targetLabel: TARGET_LABEL[r.target] || r.target,
      action: r.action,
      objectType: r.object_type,
      objectId: r.object_id,
      status: r.status,
      reason: r.reason || '',
      createdAt: r.created_at || null,
      updatedAt: r.updated_at || null,
      ageMinutes,
    });
  }
  return {
    checkedAt: new Date(nowMs).toISOString(),
    staleAfterMinutes: STALE_MINUTES,
    count: items.length,
    pendingCount: rows.length,
    items,
  };
}

module.exports = { STALE_MINUTES, toMs, dangling };
