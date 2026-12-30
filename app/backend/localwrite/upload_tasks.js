'use strict';
// 由调用方提供 BEGIN IMMEDIATE 事务。事务外执行耗时步骤，每次落进度都核对领取者。
const { randomUUID } = require('node:crypto');
// 购销方缺字段也不能阻塞明细、抵扣和单据状态。
const STEPS = ['collect', 'details', 'deduction', 'recalc', 'parties'];
const LEASE_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 3;

function installed(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v3_upload_task'").get();
}

// 必须在保存发票关联的事务内调用。重复上传不会重置在途或待核对的任务。
function record(db, invoices, target, operator, now = Date.now()) {
  const insert = db.prepare(`INSERT INTO v3_upload_task
    (invoice_id,inv_no,book,pro_id,dept_id,operator,step,state,available_at,updated_at)
    VALUES (?,?,?,?,?,?,'collect','ready',?,?) ON CONFLICT(invoice_id,inv_no) DO NOTHING`);
  const find = db.prepare('SELECT * FROM v3_upload_task WHERE invoice_id=? AND inv_no=?');
  const ids = new Set();
  const seen = new Set();
  let review = 0, done = 0;
  for (const { id, invNo } of invoices) {
    const key = JSON.stringify([id, String(invNo)]);
    if (seen.has(key)) continue;
    seen.add(key);
    insert.run(id, String(invNo), target.book, target.proId, target.deptId || '', operator || 'web', now, now);
    const task = find.get(id, String(invNo));
    if (task.pro_id !== target.proId || task.book !== target.book || task.dept_id !== (target.deptId || '')) {
      db.prepare(`UPDATE v3_upload_task SET state='review', owner=NULL, lease_until=NULL,
        note='上传目标发生变化，请核对归属', updated_at=? WHERE id=?`).run(now, task.id);
      review++;
    } else if (task.state === 'review') review++;
    else if (task.state === 'done') done++;
    else ids.add(task.id);
  }
  return { ids: [...ids], review, done };
}

function claim(db, now, id) {
  // 执行外部写时失联，网关可能已发送。保留原步骤交给人工回读，绝不凭超时重发。
  db.prepare(`UPDATE v3_upload_task SET
      state=CASE WHEN step IN ('collect','deduction') THEN 'review' ELSE 'ready' END,
      note='上次处理超时，涉及外部写时请先核对网关记录',
      lease_until=NULL, owner=NULL, updated_at=?
    WHERE state='running' AND lease_until<=?`).run(now, now);
  const job = db.prepare(`SELECT * FROM v3_upload_task WHERE state='ready' AND available_at<=?
    AND (? IS NULL OR id=?) ORDER BY available_at,id LIMIT 1`).get(now, id ?? null, id ?? null);
  if (!job) return null;
  const owner = randomUUID();
  const changed = db.prepare(`UPDATE v3_upload_task SET state='running', owner=?, lease_until=?,
    updated_at=?, attempt=attempt+1 WHERE id=? AND state='ready'`).run(owner, now + LEASE_MS, now, job.id);
  return changed.changes ? { ...job, owner, attempt: job.attempt + 1 } : null;
}

function settle(db, job, result, now) {
  const state = result.review || (result.retry && job.attempt >= MAX_ATTEMPTS) ? 'review'
    : result.retry ? 'ready' : 'done';
  const when = result.retry ? now + 60000 * job.attempt : now;
  const r = db.prepare(`UPDATE v3_upload_task SET state=?, available_at=?, note=?, updated_at=?,
    owner=NULL, lease_until=NULL WHERE id=? AND owner=? AND step=? AND state='running' AND lease_until>?`)
    .run(state, when, result.review || result.retry || null, now, job.id, job.owner, job.step, now);
  return r.changes ? state : 'lost';
}

function advance(db, job, next, now) {
  const r = db.prepare(`UPDATE v3_upload_task SET step=?, attempt=1, note=NULL, updated_at=?, lease_until=?
    WHERE id=? AND owner=? AND state='running' AND step=? AND lease_until>?`)
    .run(next, now, now + LEASE_MS, job.id, job.owner, job.step, now);
  return r.changes === 1;
}

function summary(db) {
  return { ...db.prepare(`SELECT COUNT(*) AS remaining, COUNT(*) FILTER (WHERE state='review') AS review
    FROM v3_upload_task WHERE state<>'done'`).get() };
}

async function execute(job, { tx, perform, clock }) {
  for (;;) {
    const next = STEPS[STEPS.indexOf(job.step) + 1];
    let result;
    try {
      result = await perform(job);
    } catch (e) {
      const reason = '处理异常，请核对步骤 ' + job.step;
      result = job.step === 'collect' || job.step === 'deduction' ? { review: reason } : { retry: reason };
    }
    if (result?.review || result?.retry || !next) return tx(db => settle(db, job, result || {}, clock()));
    if (!tx(db => advance(db, job, next, clock()))) return 'lost';
    job = { ...job, step: next, attempt: 1 };
  }
}

async function processTasks({ tx, perform, clock = Date.now, ids, limit = 20 }) {
  const context = { tx, perform, clock };
  let fixed = 0, incomplete = 0;
  const batch = ids ? [...new Set(ids)] : Array(limit).fill(null);
  for (const id of batch) {
    const job = tx(db => claim(db, clock(), id));
    if (!job) {
      if (id == null) break;
      continue;
    }
    const status = await execute(job, context);
    if (status === 'done') fixed++;
    else incomplete++;
  }
  return { fixed, incomplete, ...tx(summary) };
}

// 旧有全库扫描不能绕过任务的租约、退避或人工核对。两个传入列名只由仓储提供。
function excludePending(db, column) {
  if (!installed(db)) return '';
  return ` AND NOT EXISTS (SELECT 1 FROM v3_upload_task u WHERE u.inv_no=${column} AND u.state<>'done')`;
}

function validTarget(db, job, c) {
  const matches = c.books.books.filter(b => b.inScope && String(b.yishui?.proId || '') === job.pro_id);
  if (matches.length !== 1 || matches[0].key !== job.book || String(matches[0].yishui.deptId || '') !== job.dept_id) return false;
  const invoices = db.prepare('SELECT id FROM invoice WHERE invoice_no=? LIMIT 2').all(job.inv_no);
  if (invoices.length !== 1 || invoices[0].id !== job.invoice_id) return false;
  const targets = db.prepare(`SELECT d.project AS book, d.business_scope=? AS eligible
    FROM oa_invoice_relation r LEFT JOIN oa_document d ON d.id=r.oa_id WHERE r.invoice_id=?
    UNION ALL SELECT v.book, 1 FROM invoice_voucher_relation r JOIN ncc_voucher v ON v.id=r.voucher_id
    WHERE r.invoice_id=? AND v.vanished_at IS NULL`).all(c.rules.status.inScopeCode, job.invoice_id, job.invoice_id);
  return targets.length > 0 && targets.every(t => t.book === job.book && t.eligible);
}

module.exports = { installed, record, claim, advance, settle, summary, processTasks, LEASE_MS, excludePending, validTarget };
