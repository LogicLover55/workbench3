'use strict';
/**
 * 网关持久层（只写 3.0 自己的 v3_ 表）：outbox（v3_external_write）、跨进程租约（v3_write_lease）、
 * 跨进程节流（v3_write_throttle）、写批次（v3_write_batch）。
 * 传入的 db 必须是可写连接：生产只允许 repo/db.js 以 write 模式打开 test.db；测试用临时库。
 */
const { GatewayError, shText } = require('./util');

const LIVE_HELD = ['pending', 'writing', 'write_unknown', 'verified'];
const STATUSES = ['rejected', 'dry-run', 'pending', 'writing', 'write_unknown', 'verified', 'failed', 'compensated'];
/** 状态机：允许的迁移（其余一律拒绝） */
const TRANSITIONS = {
  pending: ['writing', 'failed', 'verified'],          // verified：写前回读发现已是目标状态（无需写）
  writing: ['verified', 'write_unknown', 'failed'],
  write_unknown: ['verified', 'failed', 'compensated'], // 只能经"回读确认"离开，绝不自动重写
  failed: ['compensated'],
  verified: ['compensated'],                          // 例：NCC 凭证被确认删除（冲回）
};

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ } throw e; }
}

/**
 * @param {object} db 可写连接（outbox / 批次）
 * @param {{clock, leaseDb?}} o leaseDb：租约/节流所在连接（8686 与 8888 共用同一张 v3_write_lease 时指向同一库文件；缺省 = db）
 */
function createStore(db, { clock, leaseDb = null }) {
  const ts = () => shText(clock.now());
  const L = leaseDb || db;
  const COLS = ['target', 'action', 'object_type', 'object_id', 'request_hash', 'request_json', 'mode', 'status', 'reason', 'response_json', 'verify_json',
    'object_lock', 'parent_id', 'step_no', 'compensation_of', 'batch_id', 'item_key', 'holder', 'snapshot_json', 'advice_json', 'local_status', 'local_error'];
  const j = v => (v == null ? null : (typeof v === 'string' ? v : JSON.stringify(v)));
  const parse = r => {
    if (!r) return r;
    const o = { ...r };
    for (const k of ['request_json', 'response_json', 'verify_json', 'snapshot_json', 'advice_json']) if (o[k]) { try { o[k.replace(/_json$/, '')] = JSON.parse(o[k]); } catch (e) { /* keep raw */ } }
    return o;
  };

  const outbox = {
    /** 登记一条；live 违反唯一索引（同哈希或同对象在途/已成功）返回 {conflict, existing} */
    insert(row) {
      const cols = COLS.filter(c => row[c] !== undefined);
      const vals = cols.map(c => (/_json$/.test(c) ? j(row[c]) : row[c]));
      try {
        const info = db.prepare(`INSERT INTO v3_external_write(${cols.join(',')}, created_at, updated_at) VALUES (${cols.map(() => '?').join(',')}, ?, ?)`).run(...vals, ts(), ts());
        return { id: Number(info.lastInsertRowid) };
      } catch (e) {
        if (!/UNIQUE constraint failed/i.test(e.message)) throw e;
        const existing = outbox.findLive(row.target, row.request_hash) || (row.object_lock ? outbox.findLiveByLock(row.target, row.object_lock) : null);
        return { conflict: true, existing };
      }
    },
    get: id => parse(db.prepare('SELECT * FROM v3_external_write WHERE id=?').get(id)),
    findLive: (target, hash) => parse(db.prepare(`SELECT * FROM v3_external_write WHERE mode='live' AND target=? AND request_hash=? AND status IN (${LIVE_HELD.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(target, hash, ...LIVE_HELD)),
    findLiveByLock: (target, lock) => parse(db.prepare(`SELECT * FROM v3_external_write WHERE mode='live' AND target=? AND object_lock=? AND status IN (${LIVE_HELD.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(target, lock, ...LIVE_HELD)),
    latestByLock: (target, lock) => parse(db.prepare("SELECT * FROM v3_external_write WHERE mode='live' AND target=? AND object_lock=? ORDER BY id DESC LIMIT 1").get(target, lock)),
    /** 原子迁移：仅当当前状态 ∈ from 才更新；状态机外的迁移直接抛错 */
    cas(id, from, to, patch = {}) {
      const froms = Array.isArray(from) ? from : [from];
      for (const f of froms) if (!(TRANSITIONS[f] || []).includes(to)) throw new GatewayError('BAD_STATE', `状态机不允许 ${f} → ${to}`);
      const sets = ['status=?', 'updated_at=?']; const vals = [to, ts()];
      for (const [k, v] of Object.entries(patch)) { sets.push(`${k}=?`); vals.push(/_json$/.test(k) ? j(v) : v); }
      const info = db.prepare(`UPDATE v3_external_write SET ${sets.join(',')} WHERE id=? AND status IN (${froms.map(() => '?').join(',')})`).run(...vals, id, ...froms);
      return info.changes === 1;
    },
    /** 只改附加列（不改状态） */
    patch(id, patch) {
      const sets = ['updated_at=?']; const vals = [ts()];
      for (const [k, v] of Object.entries(patch)) { if (k === 'status') throw new GatewayError('BAD_STATE', 'patch 不得改状态'); sets.push(`${k}=?`); vals.push(/_json$/.test(k) ? j(v) : v); }
      db.prepare(`UPDATE v3_external_write SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
    },
    bumpAttempt: id => db.prepare('UPDATE v3_external_write SET attempts=attempts+1, sent_at=?, updated_at=? WHERE id=?').run(ts(), ts(), id),
    list({ status, target, mode, batchId, parentId, limit = 200 } = {}) {
      const w = []; const a = [];
      if (status) { const s = [].concat(status); w.push(`status IN (${s.map(() => '?').join(',')})`); a.push(...s); }
      if (target) { w.push('target=?'); a.push(target); }
      if (mode) { w.push('mode=?'); a.push(mode); }
      if (batchId != null) { w.push('batch_id=?'); a.push(batchId); }
      if (parentId != null) { w.push('parent_id=?'); a.push(parentId); }
      return db.prepare(`SELECT * FROM v3_external_write ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id LIMIT ?`).all(...a, limit).map(parse);
    },
  };

  const lease = {
    /** 抢租约：无人持有 / 已过期 / 自己持有 → 成功（续期）；否则返回持有者 */
    acquire(target, holder, ttlMs) {
      return tx(L, () => {
        const now = clock.now();
        const r = L.prepare('SELECT holder, expires_at FROM v3_write_lease WHERE target=?').get(target);
        if (r && r.holder !== holder && Number(r.expires_at) > now) return { ok: false, heldBy: r.holder, expiresAt: Number(r.expires_at) };
        L.prepare('INSERT INTO v3_write_lease(target, holder, expires_at) VALUES (?,?,?) ON CONFLICT(target) DO UPDATE SET holder=excluded.holder, expires_at=excluded.expires_at').run(target, holder, now + ttlMs);
        return { ok: true, holder, expiresAt: now + ttlMs, tookOverFrom: r && r.holder !== holder ? r.holder : null };
      });
    },
    renew(target, holder, ttlMs) {
      const info = L.prepare('UPDATE v3_write_lease SET expires_at=? WHERE target=? AND holder=?').run(clock.now() + ttlMs, target, holder);
      return info.changes === 1;
    },
    release(target, holder) { L.prepare('DELETE FROM v3_write_lease WHERE target=? AND holder=?').run(target, holder); },
    get: target => L.prepare('SELECT target, holder, expires_at FROM v3_write_lease WHERE target=?').get(target) || null,
    activeHolder(target) { const r = lease.get(target); return r && Number(r.expires_at) > clock.now() ? r.holder : null; },
  };

  const throttle = {
    last: target => { const r = L.prepare('SELECT last_at FROM v3_write_throttle WHERE target=?').get(target); return r ? Number(r.last_at) : null; },
    mark(target, holder) { L.prepare('INSERT INTO v3_write_throttle(target, last_at, holder) VALUES (?,?,?) ON CONFLICT(target) DO UPDATE SET last_at=excluded.last_at, holder=excluded.holder').run(target, clock.now(), holder); },
  };

  const batch = {
    create(row) {
      const info = db.prepare('INSERT INTO v3_write_batch(kind, target, status, item_count, total_cents, request_hash, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(row.kind, row.target, row.status, row.item_count, row.total_cents, row.request_hash, row.note || null, ts(), ts());
      return Number(info.lastInsertRowid);
    },
    get: id => db.prepare('SELECT * FROM v3_write_batch WHERE id=?').get(id) || null,
    byHash: (kind, hash) => db.prepare('SELECT * FROM v3_write_batch WHERE kind=? AND request_hash=? ORDER BY id DESC LIMIT 1').get(kind, hash) || null,
    setStatus(id, status, note) { db.prepare('UPDATE v3_write_batch SET status=?, note=coalesce(?, note), updated_at=? WHERE id=?').run(status, note || null, ts(), id); },
    listOpen: () => db.prepare("SELECT * FROM v3_write_batch WHERE status IN ('running','partial','write_unknown')").all(),
  };

  return { db, leaseDb: L, outbox, lease, throttle, batch, tx: fn => tx(db, fn) };
}

/** 对一个可写连接执行网关所需迁移（测试临时库用；生产经 tools/p3_migrate.js → repo/db.js#migrate） */
function applyGatewaySchema(db, root) {
  const fs = require('fs'); const path = require('path');
  for (const f of ['0001_external_write.sql', '0003_gateway.sql']) db.exec(fs.readFileSync(path.join(root, 'db', 'migrations', f), 'utf8'));
}

module.exports = { createStore, applyGatewaySchema, TRANSITIONS, STATUSES, LIVE_HELD, tx };
