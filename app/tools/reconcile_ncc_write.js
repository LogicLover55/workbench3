'use strict';
/**
 * 人工复核：把 outbox 里"写后校验误判"的 NCC 凭证写入重新对账，通过则回写本地草稿。
 *
 * 场景（2026-12-09）：校验口径缺陷期间，NCC 已建凭证、outbox 记 failed（分录行数 18 vs 0）。
 * 本工具只做"重新核对已存在的写入"，不会重发任何请求：
 *   1) 用草稿重新组 spec（与写入时同一份规则）
 *   2) 按 outbox 响应里的 pk 回读 NCC（voucherQuery.do）
 *   3) 逐字段核对（行数用写入响应 details 计数，口径同 2.1）
 *   4) 通过 → localApply 回写草稿（entered + pk/号）→ outbox failed→verified（保留原 reason 进审计）
 *
 * 用法：
 *   node tools/reconcile_ncc_write.js --outbox=104              # 只核对，不改库
 *   node tools/reconcile_ncc_write.js --outbox=104 --apply       # 核对通过才落库
 */
const dbm = require('../backend/repo/db');
const { load } = require('../backend/app/config');
const N = require('../backend/gateway/builders/ncc');
const { createRealAdapters } = require('../backend/gateway/adapters');
const { createStore } = require('../backend/gateway/store');
const { applyNccVoucherWrite } = require('../backend/localwrite/ncc_apply');

const argOf = (k, dft) => { const m = process.argv.find(a => a.startsWith(`--${k}=`)); return m ? m.split('=').slice(1).join('=') : dft; };
const apply = process.argv.includes('--apply');
const outboxId = Number(argOf('outbox', '0'));
if (!outboxId) { console.error('用法：--outbox=<id> [--apply]'); process.exit(2); }

(async () => {
  const cfg = load();
  const rdb = dbm.open(cfg, { write: false });
  const row = rdb.prepare('SELECT * FROM v3_external_write WHERE id=?').get(outboxId);
  if (!row) { console.error(`outbox ${outboxId} 不存在`); process.exit(2); }
  if (row.target !== 'ncc' || row.action !== 'voucher.insert') { console.error(`outbox ${outboxId} 不是 NCC 凭证写入：${row.target}:${row.action}`); process.exit(2); }
  const resp = row.response_json ? JSON.parse(row.response_json).raw : null;
  const head = resp && resp.data && resp.data.voucher && resp.data.voucher.head;
  const pk = head && head.pk_voucher && head.pk_voucher.value;
  if (!pk) { console.error('响应里没有 pk_voucher：这次写入没有凭证，不能按"已写入"处理'); process.exit(3); }
  const detailCount = Array.isArray(resp.data.voucher.details) ? resp.data.voucher.details.length : null;

  const draft = rdb.prepare('SELECT * FROM voucher_draft WHERE draft_no=?').get(String(row.object_id));
  if (!draft) { console.error(`本地无草稿 ${row.object_id}`); process.exit(3); }
  const spec = N.specFromDraft(draft, { cfg, refs: N.createRefs(rdb), docs: [] });
  if (spec.blockers.length) { console.error('草稿组包有阻断，停止核对：' + spec.blockers.join('；')); process.exit(4); }

  const adapter = createRealAdapters(cfg).ncc;
  const rb = await adapter.readback({ kind: 'voucherByPk', bookPk: spec.spec.book.pk, pk });
  const vr = N.verifyVoucher(spec.spec, rb, pk, { detailCount });
  console.log(`outbox#${outboxId} ${row.object_id} → NCC ${rb && rb.period}期${rb && rb.num}号 pk=${pk}`);
  console.log(`回读：借贷 ${rb && rb.totalDebit}/${rb && rb.totalCredit}，摘要「${rb && rb.explanation}」，写入响应行数 ${detailCount}`);
  console.log(`核对：${vr.ok ? '通过' : '不通过'}  diffs=${JSON.stringify(vr.diffs)}  notes=${JSON.stringify(vr.notes)}`);
  if (!vr.ok) { process.exit(5); }
  if (!apply) { console.log('（只核对，未落库。带 --apply 才回写草稿并把 outbox 置 verified）'); return; }

  const wdb = dbm.open(cfg, { write: true });
  const store = createStore(wdb, { clock: { now: () => Date.now() } });
  const result = { pk, num: head.num && head.num.value, period: head.period && head.period.value, totalDebit: head.totaldebit && head.totaldebit.value };
  const applied = applyNccVoucherWrite(row, result);
  // 状态机不允许 failed→verified（failed 是终态，只允许 compensate）。这里不撬状态机：
  // 保留 failed 作为历史事实，把"人工复核改判"的证据写进 verify_json/advice_json，
  // 并以 operation_log 单独留痕（谁、何时、依据什么改判）。
  store.outbox.patch(outboxId, {
    verify_json: { ...vr, readback: rb, reconciledFrom: 'failed', reconciledAt: new Date().toISOString(), reconciledBy: 'tools/reconcile_ncc_write.js' },
    advice_json: [`2026-12-09 人工复核改判：写入其实成功（NCC ${rb && rb.period}期${rb && rb.num}号 pk=${pk}），草稿已回写 entered`,
      `原 failed 的原因${String(row.reason || '').slice(0, 120)}——voucherQuery.do 默认不返分录明细，导致行数 18 vs 0 误判`,
      '状态保留 failed（状态机不允许 failed→verified）；本行仅作历史留痕，业务以草稿 entered + 凭证 pk 为准'],
    local_status: applied.skipped ? 'none' : 'applied',
    local_error: null,
  });
  const { withWriteTx, logOperation } = require('../backend/localwrite/_core');
  withWriteTx((db) => {
    logOperation(db, {
      operationType: 'voucher.nccWrite.reconcile', objectType: 'v3_external_write', objectId: String(outboxId),
      before: { status: row.status, reason: row.reason }, after: { pk, num: result.num, period: result.period, detailCount, draftId: applied.draftId, verifyOk: true },
      operator: 'manual-review',
    });
  });
  console.log('已回写草稿：', JSON.stringify(applied));
  console.log('outbox 保留 failed，已附人工复核证据（verify_json/advice_json）');
})().catch(e => { console.error('失败：', e && e.message || e); process.exit(1); });
