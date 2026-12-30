'use strict';
/**
 * 单据人工处置（本地写）：POST /api/oa/docs/:oaId/verify-amount、POST /api/oa/docs/:oaId/exception-resolve
 *
 * 2026-12-03 第 6 批。异常中心长期挂着 200+ 条 open，但 3.0 只有「看」没有「处置出口」——
 * 金额差 14,910 的单既不能补票、也不能说"这差额就是不用票"，只能一直挂着。这两个接口是出口。
 *
 * 等价移植来源：legacy/v2_workbench2/backend/controllers/oa.js#verifyAmount / resolveException。
 * 业务判定、豁免口径、审计字段逐字照抄；改动只有"落库用独立写连接"（2.1 走 shim db.tx/run，
 * 3.0 只读运行时一律拒绝）与"状态重算改走 3.0 自己的 recalc"（同口径，按 docIds 增量）。
 *
 * 两个动作都写 manual_decision + operation_log，都能撤销：
 *   verify-amount     人工核实金额 → decision_type='amount_verified'（闭环第 7 项豁免）
 *   exception-resolve 票额差额定性：
 *       waived 差额无需发票 → invoice_short_waived
 *       deferred 差额后续补票（先按现票入账，剩余留流程）→ invoice_short_deferred
 *       carry  多出票额结转 → invoice_over_carry
 *       ack    其他异常人工核实留痕（只关异常，不改闭环口径）
 *       cancel 撤销上述定性，并把已关掉的票额类异常重新打开
 *
 * 护栏：默认干跑（返回 before/after 预览，不落库）；waived/carry 必须填说明（≥2 字）。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

function loadDoc(db, oaId) {
  const id = Number(oaId);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', 'oaId 非法');
  const d = db.prepare('SELECT * FROM oa_document WHERE id=?').get(id);
  if (!d) throw err('NOT_FOUND', `单据不存在：${id}`);
  return d;
}

/** 状态重算：与 2.1 recalcOne 同口径（按 docIds 增量，不走全量） */
function recalcOne(id) {
  const r = require('../app/queries/support/statusService').recalc({ docIds: [id], apply: true });
  return { docs: r.docs, changed: r.changed, byStatus: r.byStatus };
}

/* ───────────────────────── 人工核实金额 ───────────────────────── */

/**
 * body: { apply?, note?, cancel?, operator? }
 * 场景：借款申请额（OA 标题）与实际批准记账额（NCC 凭证）不符——凭证本身没错，
 * 只是闭环第 7 项「三方金额一致」永远过不去。核实后豁免该项并重算状态。
 */
function verifyAmount({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;
  const cancel = b.cancel === true;
  const operator = b.operator || 'web';

  const { d, existing, DK } = withWriteTxReadOnly((db) => {
    const doc = loadDoc(db, params.oaId);
    const dk = `oa|amount_verified|${doc.id}`;
    const ex = db.prepare(`SELECT note, operator, decided_at FROM manual_decision
      WHERE object_type='oa' AND decision_type='amount_verified' AND dedupe_key=?`).get(dk) || null;
    return { d: doc, existing: ex, DK: dk };
  });

  if (cancel) {
    const preview = {
      apply, cancel: true, oaId: d.id, docNo: d.doc_no,
      existing: existing ? { note: existing.note, operator: existing.operator, decidedAt: existing.decided_at } : null,
      after: { amountVerified: null, status: '恢复系统金额校验并重算' },
    };
    if (!apply) return preview;
    if (!existing) throw err('NOT_FOUND', '这张单没有人工核实记录，无需撤销');
    withWriteTx((db) => {
      db.prepare('DELETE FROM manual_decision WHERE dedupe_key=?').run(DK);
      logOperation(db, {
        operationType: 'verify_amount_cancel', objectType: 'oa', objectId: d.id,
        before: { amountVerified: true, note: existing.note }, after: { amountVerified: false }, operator,
      });
    });
    preview.recalc = recalcOne(d.id);
    return preview;
  }

  const note = String(b.note || '').trim();
  if (note.length < 2) throw err('PARAM_INVALID', '需提供核实说明 note（至少 2 个字，如「申请 2 万实批 1 万，凭证按批准额记账无误」）');

  const preview = {
    apply, cancel: false, oaId: d.id, docNo: d.doc_no,
    before: { amountCents: d.amount_cents, status: d.processing_status, existing: existing || null },
    after: { amountVerified: true, note, operator,
      effect: '闭环第 7 项「三方金额一致」豁免，单据不再挂「异常/核实金额」' },
  };
  if (!apply) return preview;

  const ts = now();
  withWriteTx((db) => {
    db.prepare(`INSERT INTO manual_decision
        (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
      VALUES ('oa',?,'amount_verified','1',?,?,?,'manual',?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        decision_value='1', note=excluded.note, operator=excluded.operator, decided_at=excluded.decided_at`)
      .run(String(d.id), note, operator, ts, DK);
    logOperation(db, {
      operationType: 'verify_amount', objectType: 'oa', objectId: d.id,
      before: { status: d.processing_status, verified: !!existing },
      after: { verified: true, note }, operator,
    });
  });
  preview.recalc = recalcOne(d.id);
  // 2026-12-14：另附 3.0 现算预演——2.1 引擎不认 3.0 新增的放行口径（如 carry 后凭证侧差额豁免），
  //   前端只认 recalc 会把「实为闭环」显示成异常。展示层优先用 recalcPreview。
  preview.recalcPreview = recalcPreviewSafe(d.id);
  return preview;
}

/* ──────────────────────── 票额差额定性 ──────────────────────── */

const DECISIONS = {
  waived: { type: 'invoice_short_waived', label: '确认差额无需发票' },
  deferred: { type: 'invoice_short_deferred', label: '确认后续补票（先按现票入账）' },
  carry: { type: 'invoice_over_carry', label: '确认多出票额结转下期' },
};

/**
 * body: { apply?, decision: waived|carry|ack|cancel, exceptionType?, note?, operator? }
 */
function resolveException({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;
  const decision = String(b.decision || 'ack');
  const operator = b.operator || 'web';
  const note = String(b.note || '').trim();

  const { d, open } = withWriteTxReadOnly((db) => {
    const doc = loadDoc(db, params.oaId);
    const rows = db.prepare(`SELECT id,exception_type,reason FROM exception_item
      WHERE object_type='oa' AND object_id=? AND status IN ('open','handling')`).all(String(doc.id));
    return { d: doc, open: rows };
  });

  if (!DECISIONS[decision] && ['ack', 'cancel'].indexOf(decision) < 0) {
    throw err('PARAM_INVALID', `decision 非法：${decision}（waived / carry / ack / cancel）`);
  }
  if (DECISIONS[decision] && note.length < 2) {
    throw err('PARAM_INVALID', '需填写说明（至少 2 个字），如「差额为分包管理费，按合同无票」');
  }

  const key = `oa|${DECISIONS[decision] ? DECISIONS[decision].type : (b.decisionType || 'ack')}|${d.id}`;
  const preview = {
    apply, oaId: d.id, docNo: d.doc_no, decision,
    label: DECISIONS[decision] ? DECISIONS[decision].label : (decision === 'ack' ? '人工核实留痕' : '撤销定性'),
    note: note || null,
    before: { status: d.processing_status, exceptions: open.map(x => ({ id: x.id, type: x.exception_type, reason: x.reason })) },
  };
  if (!apply) return preview;

  const ts = now();
  withWriteTx((db) => {
    if (decision === 'cancel') {
      const dt = String(b.decisionType || '');
      const types = dt ? [dt] : ['invoice_short_waived', 'invoice_short_deferred', 'invoice_over_carry'];
      for (const t of types) {
        db.prepare('DELETE FROM manual_decision WHERE object_type=\'oa\' AND decision_type=? AND dedupe_key=?')
          .run(t, `oa|${t}|${d.id}`);
      }
      // 撤销后把已关掉的票额类异常重新打开：审计在 operation_log 里，但异常不能"关了就再也不出现"，
      // 否则撤销等于把问题藏起来（条件真的消失了，紧接着的重算会由 resolveGone 再关回去）
      db.prepare(`UPDATE exception_item SET status='open', resolved_at=NULL, resolution_note=NULL
        WHERE object_type='oa' AND object_id=? AND status IN ('resolved','ignored')
          AND exception_type IN ('invoice_short','invoice_over','amount_mismatch')`).run(String(d.id));
    } else if (DECISIONS[decision]) {
      db.prepare(`INSERT INTO manual_decision
          (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
        VALUES ('oa',?,?,'1',?,?,?,'manual',?)
        ON CONFLICT(dedupe_key) DO UPDATE SET
          decision_value='1', note=excluded.note, operator=excluded.operator, decided_at=excluded.decided_at`)
        .run(String(d.id), DECISIONS[decision].type, note, operator, ts, key);
    }
    // 关闭对应异常（derive 侧已按定性放行，下次重算不会重建；ack 则留痕后不再重建）
    const kill = decision === 'waived' || decision === 'deferred' ? ['invoice_short', 'amount_mismatch', 'amount_consistent']
      : decision === 'carry' ? ['invoice_over', 'amount_mismatch', 'amount_consistent']
        : (b.exceptionType ? [String(b.exceptionType)] : open.map(x => x.exception_type));
    for (const x of open) {
      if (kill.indexOf(x.exception_type) < 0) continue;
      db.prepare(`UPDATE exception_item SET status='resolved', resolved_at=?, resolution_note=? WHERE id=?`)
        .run(ts, `${DECISIONS[decision] ? DECISIONS[decision].label : '人工核实'}：${note || '（无说明）'}（${operator}）`, x.id);
    }
    logOperation(db, {
      operationType: 'resolve_exception', objectType: 'oa', objectId: d.id,
      before: { status: d.processing_status, open: open.map(x => x.exception_type) },
      after: { decision, note, resolved: open.filter(x => kill.indexOf(x.exception_type) >= 0).map(x => x.exception_type) },
      operator,
    });
  });
  preview.recalc = recalcOne(d.id);
  // 2026-12-14：另附 3.0 现算预演——2.1 引擎不认 3.0 新增的放行口径（如 carry 后凭证侧差额豁免），
  //   前端只认 recalc 会把「实为闭环」显示成异常。展示层优先用 recalcPreview。
  preview.recalcPreview = recalcPreviewSafe(d.id);
  return preview;
}

/** 只读借用：开一个写连接只做 SELECT（避免为读预览再开一条只读连接） */
function withWriteTxReadOnly(fn) {
  const dbm = require('../repo/db');
  const db = dbm.open(require('./_core').cfg(), { write: true });
  try { return fn(db); } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/* ──────────────────────── 人工结单（无需处理） ──────────────────────── */

/**
 * body: { apply?, note?, cancel?, operator? }
 *
 * 2026-12-14 项目负责人要求：「OA 单据留一个无需处理按钮，作为我人工兜底使用」。
 * 语义与「标记不适用」刻意分开：
 *   mark-not-applicable 改的是 needs_invoice_final（等于告诉系统「这单按流程不该有票」），
 *   会污染需票判定口径；本动作**什么都不改**，只写一条 manual_decision(manual_no_action)，
 *   让状态机在 status.compute 最前面早退到 no_action（doc 标「无需处理」）。
 *   金额 / 票 / 抵扣 / 凭证 / 回写数据一概不碰，撤销只删这条决策。
 *
 * 2026-12-17：落库后补调 recalcOne（3.0 statusService → localwrite/sync.recalc，按 docIds 增量），
 *   让 processing_status / next_action 当次就跟状态机对齐，不再等下一轮同步重算才把派生列改掉
 *   （否则当天一致性质检会报状态漂移，且「待生成凭证」候选仍按旧值把它列出来）。
 *   重算失败不影响已落库的决策，只把错误随 recalc 一起返回。
 */
function closeNoAction({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;
  const cancel = b.cancel === true;
  const operator = b.operator || 'web';

  const { d, existing, DK } = withWriteTxReadOnly((db) => {
    const doc = loadDoc(db, params.oaId);
    const dk = `oa|manual_no_action|${doc.id}`;
    const ex = db.prepare(`SELECT note, operator, decided_at FROM manual_decision
      WHERE object_type='oa' AND decision_type='manual_no_action' AND dedupe_key=?`).get(dk) || null;
    return { d: doc, existing: ex, DK: dk };
  });

  if (cancel) {
    const preview = {
      apply, cancel: true, oaId: d.id, docNo: d.doc_no,
      existing: existing ? { note: existing.note, operator: existing.operator, decidedAt: existing.decided_at } : null,
      after: { manualNoAction: null, status: '撤销人工结单，回到系统口径重算' },
    };
    if (!apply) return preview;
    if (!existing) throw err('NOT_FOUND', '这张单没有人工结单记录，无需撤销');
    withWriteTx((db) => {
      db.prepare('DELETE FROM manual_decision WHERE dedupe_key=?').run(DK);
      logOperation(db, {
        operationType: 'manual_no_action_cancel', objectType: 'oa', objectId: d.id,
        before: { manualNoAction: true, note: existing.note }, after: { manualNoAction: false }, operator,
      });
    });
    preview.recalc = recalcSafe(d.id);
    preview.recalcPreview = recalcPreviewSafe(d.id);
    return preview;
  }

  const note = String(b.note || '').trim();
  const preview = {
    apply, cancel: false, oaId: d.id, docNo: d.doc_no,
    before: { status: d.processing_status, existing: existing || null },
    after: { manualNoAction: true, note: note || null, operator,
      effect: '单据标「无需处理」、不再出现在未闭环/异常里；不动金额、发票、凭证任何数据，可撤销' },
  };
  if (!apply) return preview;

  const ts = now();
  withWriteTx((db) => {
    db.prepare(`INSERT INTO manual_decision
        (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
      VALUES ('oa',?,'manual_no_action','1',?,?,?,'manual',?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        decision_value='1', note=excluded.note, operator=excluded.operator, decided_at=excluded.decided_at`)
      .run(String(d.id), note || null, operator, ts, DK);
    logOperation(db, {
      operationType: 'manual_no_action', objectType: 'oa', objectId: d.id,
      before: { status: d.processing_status, existing: !!existing },
      after: { manualNoAction: true, note: note || null }, operator,
    });
  });
  preview.recalc = recalcSafe(d.id);
  preview.recalcPreview = recalcPreviewSafe(d.id);
  return preview;
}

/** 重算落库（增量）：失败不抛，错误随结果返回（决策已提交，不能因为派生刷新失败把整次动作报成失败） */
function recalcSafe(oaId) {
  try {
    return recalcOne(oaId);
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
}

/** 只读重算预演（不落库）：与 localwrite/oa.js 同一实现，避免两套口径 */
function recalcPreviewSafe(oaId) {
  try {
    const Q = require('../app/queries');
    return Q.recalcPreview({ oaIds: [Number(oaId)] });
  } catch (e) {
    return { error: e.message };
  }
}

/* ──────────────────────── 人工核实（统一裁定入口） ──────────────────────── */

/**
 * 2026-12-23：把「人工核实金额」（verify-amount）与「票额差额定性」（exception-resolve）并成一个入口。
 * 原有两个接口保留兼容（老测试/老调用照旧），新前端统一走 POST /api/oa/docs/:oaId/manual-decide：
 *
 *   kind:
 *     verify_basis  以凭证 / 批准额为准（amount_verified，decision_value 存结构化依据 {basis,basisCents,voucherNo}）
 *     waive_short   差额无需发票（invoice_short_waived）
 *     defer_short   后续补票（invoice_short_deferred）
 *     carry_over    多出票额结转下期（invoice_over_carry）
 *     fix_amount    修正单据金额（改 oa_document.amount_cents / amount_source='manual'，非豁免）
 *     ack           仅人工核实留痕（只关未决异常，不改闭环口径）
 *     cancel        撤销已生效的人工裁定（按 decisionType，未指定则撤销全部四类）
 *
 * 护栏：默认干跑；需说明的裁定 note ≥2 字；同一差额维度只允许一个生效裁定（冲突直接拦截）；
 * 每动作写 before/after 审计；落库后按 docId 增量重算并附 3.0 现算预演。
 */
const MANUAL_KINDS = {
  verify_basis: { type: 'amount_verified', label: '以凭证 / 批准额为准（人工核实金额）', needNote: true },
  waive_short: { type: 'invoice_short_waived', label: '差额无需发票', needNote: true },
  defer_short: { type: 'invoice_short_deferred', label: '后续补票', needNote: true },
  carry_over: { type: 'invoice_over_carry', label: '多出票额结转下期', needNote: true },
  fix_amount: { type: null, label: '修正单据金额', needNote: true },
  ack: { type: null, label: '人工核实留痕', needNote: false },
  cancel: { type: null, label: '撤销已有人工裁定', needNote: false },
};
const MANUAL_TYPES = ['amount_verified', 'invoice_short_waived', 'invoice_short_deferred', 'invoice_over_carry'];
const WAIVER_TYPES = ['invoice_short_waived', 'invoice_short_deferred', 'invoice_over_carry'];
const KILL_OF = {
  verify_basis: ['amount_mismatch', 'amount_consistent'],
  waive_short: ['invoice_short', 'amount_mismatch', 'amount_consistent'],
  defer_short: ['invoice_short', 'amount_mismatch', 'amount_consistent'],
  carry_over: ['invoice_over', 'amount_mismatch', 'amount_consistent'],
};
const REOPEN_OF = {
  amount_verified: ['amount_mismatch', 'amount_consistent'],
  invoice_short_waived: ['invoice_short', 'amount_mismatch', 'amount_consistent'],
  invoice_short_deferred: ['invoice_short', 'amount_mismatch', 'amount_consistent'],
  invoice_over_carry: ['invoice_over', 'amount_mismatch', 'amount_consistent'],
};
const BODIES = ['voucher', 'approved', 'invoice'];

function manualDecide({ params, body }) {
  const b = body || {};
  const apply = b.apply === true;
  const kind = String(b.kind || '');
  const operator = b.operator || 'web';
  const note = String(b.note || '').trim();
  const K = MANUAL_KINDS[kind];
  if (!K) throw err('PARAM_INVALID', `kind 非法：${kind}（verify_basis / waive_short / defer_short / carry_over / fix_amount / ack / cancel）`);
  if (K.needNote && note.length < 2) {
    throw err('PARAM_INVALID', '需填写核实说明 note（至少 2 个字，写清依据/口径）');
  }

  const { d, open, existing } = withWriteTxReadOnly((db) => {
    const doc = loadDoc(db, params.oaId);
    const rows = db.prepare(`SELECT id,exception_type,reason FROM exception_item
      WHERE object_type='oa' AND object_id=? AND status IN ('open','handling')`).all(String(doc.id));
    const ex = db.prepare(`SELECT decision_type, decision_value, note, operator, decided_at FROM manual_decision
      WHERE object_type='oa' AND object_id=? AND decision_type IN ('amount_verified','invoice_short_waived','invoice_short_deferred','invoice_over_carry')
      ORDER BY id`).all(String(doc.id));
    return { d: doc, open: rows, existing: ex };
  });
  const byType = new Map(existing.map(x => [x.decision_type, x]));

  /* ── 撤销 ── */
  if (kind === 'cancel') {
    const wanted = b.decisionType ? String(b.decisionType) : null;
    if (wanted && MANUAL_TYPES.indexOf(wanted) < 0) {
      throw err('PARAM_INVALID', `decisionType 非法：${wanted}（${MANUAL_TYPES.join(' / ')}）`);
    }
    if (wanted && !byType.has(wanted)) throw err('NOT_FOUND', `这张单没有「${wanted}」人工裁定，无需撤销`);
    const types = wanted ? [wanted] : [...byType.keys()];
    if (!types.length) throw err('NOT_FOUND', '这张单没有可撤销的人工裁定');
    const preview = {
      apply, oaId: d.id, docNo: d.doc_no, kind, label: K.label, decisionType: wanted,
      note: note || null,
      before: { status: d.processing_status, decisions: existing.map(x => ({ decisionType: x.decision_type, note: x.note })) },
      after: { cancelled: types, effect: '撤销后恢复系统按原始数据校验并重算；已关闭的票额类异常会重新打开' },
    };
    if (!apply) return preview;
    const ts = now();
    withWriteTx((db) => {
      for (const t of types) {
        db.prepare(`DELETE FROM manual_decision WHERE object_type='oa' AND decision_type=? AND dedupe_key=?`)
          .run(t, `oa|${t}|${d.id}`);
      }
      const reopen = [...new Set(types.reduce((a, t) => a.concat(REOPEN_OF[t] || []), []))];
      if (reopen.length) {
        db.prepare(`UPDATE exception_item SET status='open', resolved_at=NULL, resolution_note=NULL
          WHERE object_type='oa' AND object_id=? AND status IN ('resolved','ignored')
            AND exception_type IN (${reopen.map(() => '?').join(',')})`).run(String(d.id), ...reopen);
      }
      logOperation(db, {
        operationType: 'manual_decide_cancel', objectType: 'oa', objectId: d.id,
        before: { status: d.processing_status, decisions: existing.map(x => ({ decisionType: x.decision_type, note: x.note })) },
        after: { cancelled: types, note: note || null }, operator,
      });
    });
    preview.recalc = recalcOne(d.id);
    preview.recalcPreview = recalcPreviewSafe(d.id);
    return preview;
  }

  /* ── 修正单据金额 ── */
  if (kind === 'fix_amount') {
    const amountCents = Number(b.amountCents);
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw err('PARAM_INVALID', 'amountCents 非法：需为正整数（单位：分）');
    }
    if (byType.has('amount_verified')) {
      throw err('BLOCKED_BY_CHECK', '该单据已有人工核实金额（豁免）裁定，请先撤销再修正金额', {
        blockers: [{ code: 'amount_verified_active', message: '已有人工核实金额裁定，请先撤销' }],
      });
    }
    const preview = {
      apply, oaId: d.id, docNo: d.doc_no, kind, label: K.label, decisionType: null,
      note,
      before: { status: d.processing_status, amountCents: d.amount_cents, amountSource: d.amount_source },
      after: { amountCents, amountSource: 'manual', note, operator,
        effect: `单据金额改为 ${(amountCents / 100).toFixed(2)} 元并按新金额重新校验（不是豁免，不改发票/凭证）` },
    };
    if (!apply) return preview;
    const ts = now();
    withWriteTx((db) => {
      db.prepare(`UPDATE oa_document SET amount_cents=?, amount_source='manual' WHERE id=?`).run(amountCents, d.id);
      logOperation(db, {
        operationType: 'fix_amount', objectType: 'oa', objectId: d.id,
        before: { amountCents: d.amount_cents, amountSource: d.amount_source, status: d.processing_status },
        after: { amountCents, amountSource: 'manual', note }, operator,
      });
    });
    preview.recalc = recalcOne(d.id);
    preview.recalcPreview = recalcPreviewSafe(d.id);
    return preview;
  }

  /* ── 仅留痕 ── */
  if (kind === 'ack') {
    const exceptionType = b.exceptionType ? String(b.exceptionType) : null;
    const hit = exceptionType ? open.filter(x => x.exception_type === exceptionType) : open;
    const preview = {
      apply, oaId: d.id, docNo: d.doc_no, kind, label: K.label, decisionType: null,
      note: note || null,
      before: { status: d.processing_status, exceptions: open.map(x => ({ id: x.id, type: x.exception_type, reason: x.reason })) },
      after: { ack: true, closed: hit.map(x => x.exception_type),
        effect: '只关闭未决异常记录并留痕，不改变闭环口径与状态' },
    };
    if (!apply) return preview;
    const ts = now();
    withWriteTx((db) => {
      for (const x of hit) {
        db.prepare(`UPDATE exception_item SET status='resolved', resolved_at=?, resolution_note=? WHERE id=?`)
          .run(ts, `人工核实留痕：${note || '（无说明）'}（${operator}）`, x.id);
      }
      logOperation(db, {
        operationType: 'manual_decide_ack', objectType: 'oa', objectId: d.id,
        before: { status: d.processing_status, open: hit.map(x => x.exception_type) },
        after: { ack: true, note: note || null }, operator,
      });
    });
    preview.recalc = recalcOne(d.id);
    preview.recalcPreview = recalcPreviewSafe(d.id);
    return preview;
  }

  /* ── 写入生效裁定：verify_basis / waive_short / defer_short / carry_over ── */
  const type = K.type;
  if (type && WAIVER_TYPES.indexOf(type) >= 0) {
    const conflict = existing.find(x => WAIVER_TYPES.indexOf(x.decision_type) >= 0 && x.decision_type !== type);
    if (conflict) {
      throw err('BLOCKED_BY_CHECK', `已有「${(MANUAL_KINDS[Object.keys(MANUAL_KINDS).find(k => MANUAL_KINDS[k].type === conflict.decision_type)] || {}).label || conflict.decision_type}」裁定，同一差额只能有一个结论，请先撤销`, {
        blockers: [{ code: 'decision_conflict', message: `已有裁定：${conflict.decision_type}（${conflict.note || '无说明'}）` }],
      });
    }
  }
  let decisionValue = '1';
  let extraAfter = {};
  if (kind === 'verify_basis') {
    const basis = String(b.basis || 'approved');
    if (BODIES.indexOf(basis) < 0) throw err('PARAM_INVALID', `basis 非法：${basis}（voucher / approved / invoice）`);
    const basisCents = Number(b.basisCents);
    if (!Number.isInteger(basisCents) || basisCents <= 0) {
      throw err('PARAM_INVALID', '需填写基准金额 basisCents（正整数，单位：分）');
    }
    decisionValue = JSON.stringify({ basis, basisCents, voucherNo: b.voucherNo ? String(b.voucherNo) : null, source: 'manual_verify' });
    extraAfter = { basis, basisCents, voucherNo: b.voucherNo ? String(b.voucherNo) : null };
  }
  const kill = KILL_OF[kind] || [];
  const toClose = open.filter(x => kill.indexOf(x.exception_type) >= 0);
  const preview = {
    apply, oaId: d.id, docNo: d.doc_no, kind, label: K.label, decisionType: type,
    note,
    before: { status: d.processing_status, decisions: existing.map(x => ({ decisionType: x.decision_type, note: x.note })),
      exceptions: open.map(x => ({ id: x.id, type: x.exception_type, reason: x.reason })) },
    after: Object.assign({ decisionType: type, decisionValue, note, operator, closed: toClose.map(x => x.exception_type) }, extraAfter, {
      effect: kind === 'verify_basis'
        ? '闭环「三方金额一致」校验豁免，单据按现凭证/批准额继续流转；不改金额、发票、凭证，可撤销'
        : kind === 'defer_short'
          ? '按现票先入账，剩余差额留流程待补票；可撤销'
          : kind === 'carry_over'
            ? '本期单据闭环，凭证侧多出票额挂待关联（等下次结算补关联）；可撤销'
            : '单据按发票金额闭环，不再催补票；可撤销',
    }),
  };
  if (!apply) return preview;
  const ts = now();
  withWriteTx((db) => {
    db.prepare(`INSERT INTO manual_decision
        (object_type,object_id,decision_type,decision_value,note,operator,decided_at,source,dedupe_key)
      VALUES ('oa',?,?,?,?,?,?,'manual',?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        decision_value=excluded.decision_value, note=excluded.note, operator=excluded.operator, decided_at=excluded.decided_at`)
      .run(String(d.id), type, decisionValue, note, operator, ts, `oa|${type}|${d.id}`);
    for (const x of toClose) {
      db.prepare(`UPDATE exception_item SET status='resolved', resolved_at=?, resolution_note=? WHERE id=?`)
        .run(ts, `${K.label}：${note}（${operator}）`, x.id);
    }
    logOperation(db, {
      operationType: 'manual_decide', objectType: 'oa', objectId: d.id,
      before: { status: d.processing_status, decisions: existing.map(x => ({ decisionType: x.decision_type, note: x.note })),
        open: open.map(x => x.exception_type) },
      after: Object.assign({ kind, decisionType: type, decisionValue, note, closed: toClose.map(x => x.exception_type) }, extraAfter),
      operator,
    });
  });
  preview.recalc = recalcOne(d.id);
  preview.recalcPreview = recalcPreviewSafe(d.id);
  return preview;
}

module.exports = { verifyAmount, resolveException, closeNoAction, manualDecide };
