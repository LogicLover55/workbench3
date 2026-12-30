'use strict';
/**
 * 转账/工资凭证：预演与生成草稿
 *   POST /api/transfer/voucher-plan  只读预演（账簁/模板/分录/阻断）
 *   POST /api/transfer/voucher       apply:true 落 voucher_draft（不写 NCC、不碰 OA）
 *
 * 2026-12-03 第 7 批。规则引擎在 3.0 原生 app/queries/services/transferVoucherService.js：
 *   - 社保三分项按 D5/F-242「只认源明细」从候选 detail 组装（不是 2.1 的历史比例分摊）
 *   - 工资按「发工资」形态拆代扣（gross/net/tax/pension/medical/fund…，F-240）
 * 本模块只补"把 plan 的结果写进 voucher_draft"这一段，写库走独立写连接（同其它本地写接口）。
 *
 * 与 2.1 的差异（有意为之，均已在报告里说明）：
 *   1) 2.1 generate 末尾会调 linkDocs 顺手把单据挂上；3.0 这一步拆出去（link-docs 已是独立接口），
 *      这里只回填 transfer_batch_item.voucher_draft_id / oa_doc_id —— 不改动单据关联口径。
 *   2) 生成后对已关联单据跑一次增量状态重算（2.1 靠 linkDocs 内的 recalc 顺带完成）。
 * 护栏与 2.1 一致：默认干跑；只落草稿；已生成未作废的草稿阻断（draft_exists 来自 plan）。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

let _svc = null;
function svc() { return _svc || (_svc = require('../app/queries/services/transferVoucherService')); }

let _cfgMod = null;
function bookAbbr(book) {
  if (!_cfgMod) _cfgMod = require('../app/queries/support/config');
  return _cfgMod.bookAbbr(book) || String(book || '').toUpperCase();
}

/** 草稿号：DR-<账簿缩写>-<YYYYMM>-<3 位序号>，与 2.1 draftRepo.nextDraftNo 逐字一致 */
function nextDraftNo(db, book, period) {
  const prefix = `DR-${bookAbbr(book)}-${String(period || '').replace('-', '')}`;
  const row = db.prepare('SELECT draft_no FROM voucher_draft WHERE draft_no LIKE ? ORDER BY draft_no DESC LIMIT 1').get(`${prefix}-%`);
  const seq = row ? Number(String(row.draft_no).split('-').pop()) + 1 : 1;
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}

function insertDraft(db, d, draftNo) {
  const ts = now();
  const res = db.prepare(`INSERT INTO voucher_draft
    (draft_no,book,fiscal_year,period,voucher_date,source_type,oa_id,oa_ids,status,template_version,template_json,
     summary,attachment,meta_json,
     total_debit_cents,total_credit_cents,lines_json,validation_json,confirmed_by,confirmed_at,
     ncc_pk_voucher,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    draftNo, d.book, d.fiscalYear, d.period, d.voucherDate || null, d.sourceType, d.oaId || null,
    d.oaIds ? JSON.stringify(d.oaIds) : null, d.status || 'draft', d.templateVersion || null,
    d.templateSnapshot ? JSON.stringify(d.templateSnapshot) : null,
    d.summary || null, d.attachment == null ? null : Number(d.attachment),
    d.meta ? JSON.stringify(d.meta) : null,
    d.totalDebitCents || 0, d.totalCreditCents || 0, JSON.stringify(d.lines || []),
    null, null, null, null, ts, ts,
  );
  return Number(res.lastInsertRowid);
}

/** 预演（只读）：入参 itemIds / batchId / candidateIds 三选一（localwrite 约定：handler 收 {params,query,body}） */
function plan({ body }) {
  const b = body || {};
  const sel = {
    itemIds: Array.isArray(b.itemIds) ? b.itemIds.map(Number).filter(Boolean) : undefined,
    batchId: b.batchId ? Number(b.batchId) : undefined,
    candidateIds: Array.isArray(b.candidateIds) && b.candidateIds.length ? b.candidateIds.map(String) : undefined,
  };
  if (!sel.itemIds && !sel.batchId && !sel.candidateIds) throw err('PARAM_INVALID', '需提供 itemIds / batchId / candidateIds 之一');
  const r = svc().plan(sel);
  return {
    apply: false, ...r,
    plans: r.plans.map(p => ({
      ...p,
      // 前端只关心"能不能生成 + 分录"，工资明细等大对象不回传，避免响应膨胀
      salaryDetail: undefined,
    })),
    hint: '预演只读：不写库、不连 NCC。确认无误后再生成草稿；写 NCC 仍在凭证页操作。',
  };
}

function generate({ body }) {
  const b = body || {};
  const pre = svc().plan({
    itemIds: Array.isArray(b.itemIds) ? b.itemIds.map(Number).filter(Boolean) : undefined,
    batchId: b.batchId ? Number(b.batchId) : undefined,
    candidateIds: Array.isArray(b.candidateIds) && b.candidateIds.length ? b.candidateIds.map(String) : undefined,
  });
  if (b.apply !== true) return { apply: false, ...pre, hint: '预览：未保存' };

  const todo = pre.plans.filter(p => p.ready);
  const blocked = pre.plans.filter(p => !p.ready).map(p => ({ itemId: p.itemId, summary: p.summary, blockers: p.blockers }));
  if (!todo.length) return { apply: true, created: [], blocked, count: 0, hint: '没有可生成的凭证（全部被阻断）' };

  const operator = b.operator || 'web';
  const created = [];
  const rewritten = [];   // 需要重算状态的单据（事务外做，recalc 自己开写事务）

  withWriteTx((db) => {
    for (const p of todo) {
      const lines = (p.lines || []).map((l, i) => ({ ...l, no: i + 1 }));
      const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      if (debit !== credit) throw err('DRAFT_INVALID', `${p.projectLabel || p.project} ${p.summary}：借贷不平（借 ${debit} / 贷 ${credit}），不落库`);
      const draftNo = nextDraftNo(db, p.book, p.period);
      const id = insertDraft(db, {
        draftNo, book: p.book, fiscalYear: Number(String(p.period).slice(0, 4)), period: p.period,
        voucherDate: p.voucherDate, sourceType: 'transfer',
        oaId: p.oaDocId || null, oaIds: p.oaDocId ? [p.oaDocId] : null,
        status: 'draft', templateVersion: pre.templateVersion,
        templateSnapshot: { file: 'config/rules/transfer-voucher.json', template: 'transfer', variant: p.templateKey, label: p.templateLabel },
        summary: p.summary, attachment: 1,
        totalDebitCents: debit, totalCreditCents: credit, lines,
        meta: {
          transfer: {
            itemId: p.itemId, batchId: p.batchId, candidateId: p.candidateId || null,
            project: p.project, projectLabel: p.projectLabel,
            oaFdId: p.oaFdId, kind: p.kind, templateKey: p.templateKey, histRef: p.histRef, issueDate: p.issueDate,
          },
          ruleVersion: pre.templateVersion, generatedAt: now(), operator,
          docCount: p.oaDocId ? 1 : 0,
          warnings: (p.warnings || []).map(w => w.message),
        },
      }, draftNo);
      // 明细行回填草稿号：按批次行或候选行各回各的
      if (typeof p.itemId === 'number') {
        db.prepare('UPDATE transfer_batch_item SET voucher_draft_id=?, oa_doc_id=COALESCE(oa_doc_id, ?) WHERE id=?')
          .run(id, p.oaDocId || null, p.itemId);
      } else if (p.candidateId) {
        db.prepare('UPDATE transfer_batch_item SET voucher_draft_id=?, oa_doc_id=COALESCE(oa_doc_id, ?) WHERE candidate_id=?')
          .run(id, p.oaDocId || null, p.candidateId);
      }
      if (p.oaDocId) rewritten.push(Number(p.oaDocId));
      created.push({ itemId: p.itemId, draftId: id, draftNo, summary: p.summary, book: p.book, period: p.period,
        amountText: p.amountText, lineCount: lines.length });
    }
    logOperation(db, {
      operationType: 'transfer.voucher.generate', objectType: 'voucher_draft',
      objectId: created.map(x => x.draftId).join(','),
      after: { count: created.length, draftNos: created.map(x => x.draftNo), blocked: blocked.length, selection: b.itemIds || b.batchId || b.candidateIds || null },
      operator,
    });
  });

  // 已挂单据的：生成凭证后状态应推进（2.1 靠 linkDocs 内的 recalc 顺带做，这里显式做）
  let recalc = null;
  if (rewritten.length) {
    try {
      const r = require('../app/queries/support/statusService').recalc({ docIds: [...new Set(rewritten)], apply: true });
      recalc = { docs: r.docs, changed: r.changed };
    } catch (e) { recalc = { error: e.message }; }
  }

  return { apply: true, created, blocked, count: created.length, draftNos: created.map(x => x.draftNo), recalc,
    hint: `已生成 ${created.length} 张凭证草稿${blocked.length ? `，${blocked.length} 条阻断（见明细）` : ''}。下一步在凭证页核对后写入 NCC。` };
}

module.exports = { plan, generate };
