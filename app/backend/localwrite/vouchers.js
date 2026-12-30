'use strict';
/**
 * 凭证详情页本地写接口（2026-12-02 新建，"本地写入·组2"任务书）。
 * 等价移植对象：legacy/v2_workbench2/backend/controllers/vouchers.js 的同名函数
 * （linkOa / oaGap / unlinkOa / unlinkInvoice / oaExempt / manualClose），以及
 * services/voucherService.js#bind、services/voucherDraftService.js#save / #cancel。
 *
 * 范式：与已落地的 9 个本地写接口一致——默认 dry-run（预览 before/after），
 * body.apply===true 才真正落库；落库后写 operation_log 审计。
 *
 * ── 范围裁定（记录依据，供用户核实） ──
 * 1) link-oa / unlink-oa：2.1 在写完 oa_voucher_relation 后会调用
 *    linkSyncService.sync(voucherId,{apply:true}) 把"凭证↔发票"关系与该凭证挂的单据对齐，
 *    再调用 statusService.recalc({docIds:[oaId],apply:true}) 落库重算单据状态。3.0 的
 *    backend/localwrite/sync.js（阶段 A+B+C，已完成审计）里的 syncVoucherRelations() 正是
 *    linkSyncService.sync 的等价实现，recalc() 的入参口径（docIds）与 2.1 完全一致——
 *    直接调用它复用，不重新发明；不是我负责的文件，只作为只读消费方调用其导出函数。
 * 2) unlink-invoice：2.1 调用 `statusService.recalc({apply:false})`（**不传 docIds**，默认
 *    全库预演）。3.0 的 sync.recalc 按任务书"阶段 D 不做"裁决，拒绝不传 docIds 的全量模式
 *    （见 sync.js 头注释）。这里改为按本次解绑实际波及的单据 id 传 docIds 调用只读
 *    statusModel.recalcPreview 做预演——范围更窄（只看波及单据，不看全库），是本模块在
 *    不违反"阶段 D 不做"前提下能给出的最接近等价物，记为与 2.1 的刻意差异。
 * 3) PUT drafts/:id（save）：2.1 的 validateLines() 第 2/3 项（科目在账簿存在 / 辅助核算
 *    档案可解析）在本地缓存（ncc_ref）未命中时，会现查 NCC（refService.auxResolve /
 *    subjectPk 的 live 分支：子进程 + CDP 会话），这类"现查"属于连外部系统的读，与本模块
 *    "只改 3.0 自己的 SQLite、不连外部系统"的边界冲突。本实现把这两项检查收窄为"只认本地
 *    ncc_ref 缓存"：缓存命中=通过，缓存未命中=warning（不是 blocker，因为无法区分"真的没有"
 *    与"缓存过期"）——因此比 2.1 更宽松（2.1 现查后确认真缺失会 hard-block，本模块缓存未命中
 *    只提示人工去 2.1/NCC 核对）。同样收窄：不做 auxDef.fill 自动补辅助、不做 cashflow.apply
 *    自动清理现金流分析——这两步在 2.1 里都是"锦上添花"的自动纠正，不补不会让数据变脏，只是
 *    少了自动修复，用户仍可在前端手填后保存。
 * 4) POST drafts/:id/regenerate：判定不实现，维持 403。原因：无论是报销/结算分支
 *    （draftSvc.generate → rules/voucherRender.js 全套模板匹配/变体选择/现金流自动填充/
 *    辅助核算自动填充，体量堂堂一个独立规则引擎）还是转账分支（transferVoucherService.plan，
 *    属于组1负责的转账域)，走到最后都会调用 save()，继承上面第 3 条里"科目/辅助核算现查"的
 *    外部依赖——与 vouchers.generate 被判定不实现是同一类性质（规则引擎体量过大 + 深度耦合
 *    NCC 现查），不属于"无争议本地写"范围，不强行实现。
 *
 * 复用：backend/localwrite/_core.js（withWriteTx/now/logOperation/err）、
 *       backend/domain/rules（P2 纯规则：subjectRole.voucherRole、voucher.validateBind、labels）、
 *       backend/localwrite/sync.js#recalc（只读消费，不修改）、
 *       backend/app/queries/statusModel.js#recalcPreview（只读预演）。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');
const N = require('../domain/rules');

function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }

/** 档案名归一化（与 2.1 normName / gateway builders 同口径：NFKC + 去空白） */
const normName = s => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '');

/**
 * 辅助档案本地命中判定（2026-12-11）
 * 先按 code 精确查；未命中再整类过一遍按归一化名称比 —— 全/半角括号不同的同一档案
 * （草稿「示例建设有限公司」vs NCC 档案「示例建设有限公司」）
 * 精确查会一直判「本地缺档」，用户改了科目重存仍红，白跑一次现查。
 * 数量小（客商 15 / 人员 7 / 项目 2 / 班组 1），成本可忽略。
 */
function auxHitLocal(db, refType, val) {
  if (db.prepare('SELECT 1 x FROM ncc_ref WHERE ref_type=? AND code=?').get(refType, String(val))) return true;
  const want = normName(val);
  for (const r of db.prepare('SELECT payload_json FROM ncc_ref WHERE ref_type=?').all(refType)) {
    if (!r.payload_json) continue;
    try {
      if (normName(JSON.parse(r.payload_json).m_checkvaluename) === want) return true;
    } catch (e) { /* 坏缓存跳过 */ }
  }
  return false;
}
function posInt(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw err('PARAM_INVALID', `${name} 非法`);
  return n;
}

function cfgRules() { return require('./_core').cfg().rules; }

/**
 * 2026-12-11（用户）：草稿里「项目」辅助核算按账簿默认补。
 *
 * 背景：松岭账簿里用松岭项目单据生成的草稿，项目辅助默认就该是「【示例建工】示例发电改造
 * 建筑安装工程」。后端生成草稿时 auxDef.fill 已补，但**只在生成那一刻**；用户在编辑器换科目、
 * 加行之后保存，行上就没有项目 —— 只能手打档案全名，打错还得靠保存校验红字。
 *
 * 一账簿一项目（books.json: auxProject / yishui.proName / ncc.name 去「-基准账簿」），
 * 与 refService.projectNameOf / auxDefService.fill 的 project 分支同口径。
 * 只补 project，不碰班组/客商/人员（那些靠单据标题与人工，不能猜）。
 */
function defaultProjectOf(book) {
  try {
    const cfg = require('./_core').cfg();
    const b = ((cfg.books && cfg.books.books) || []).find(x => x.key === book);
    if (!b) return null;
    if (b.auxProject) return String(b.auxProject).trim();
    if (b.yishui && b.yishui.proName) return String(b.yishui.proName).trim();
    if (b.ncc && b.ncc.name) return String(b.ncc.name).replace(/[-－]基准账簿$/, '').trim();
    return null;
  } catch (e) { return null; }
}

/** 该科目在 NCC 配了「项目」(0010) 辅助吗（只读本地 ncc_ref.auxdef 缓存，不联网） */
function needsProject(db, book, code) {
  let r = null;
  try {
    r = db.prepare("SELECT payload_json FROM ncc_ref WHERE ref_type='auxdef' AND book=? AND code=?").get(book, String(code || ''));
  } catch (e) { return false; }   // 精简库/测试夹具没有 payload_json 列 → 当作没配，不阻断
  if (!r || !r.payload_json) return false;
  try {
    const arr = JSON.parse(r.payload_json);
    return Array.isArray(arr) && arr.some(x => String((x && x.code) || '').trim() === '0010');
  } catch (e) { return false; }
}

/** 就地补项目辅助，返回补了哪些行（给前端提示） */
function fillProjectAux(db, book, lines) {
  const dp = defaultProjectOf(book);
  const filled = [];
  if (!dp) return { lines, filled, project: null };
  for (const [i, l] of (lines || []).entries()) {
    if (!l || !l.subjectCode) continue;
    l.aux = l.aux || {};
    if (String(l.aux.project || '').trim()) continue;
    if (!needsProject(db, book, l.subjectCode)) continue;
    l.aux.project = dp;
    filled.push({ line: i + 1, subjectCode: String(l.subjectCode), kind: 'project', value: dp });
  }
  return { lines, filled, project: dp };
}

/** 同一张凭证已被别的单据占用多少（排除当前 oaId）；已消失凭证的残留关系不占额 */
function voucherRemain(db, voucherId, excludeOaId, debitCents, gapCents) {
  const row = db.prepare(`SELECT IFNULL(SUM(IFNULL(r.allocation_cents, o.amount_cents)),0) s
      FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id
      JOIN ncc_voucher v ON v.id=r.voucher_id
     WHERE r.voucher_id=? AND r.oa_id<>? AND v.vanished_at IS NULL`).get(voucherId, excludeOaId);
  const linkedSum = Number(row.s || 0);
  return { linkedSum, remain: Math.max(0, Number(debitCents || 0) - Number(gapCents || 0) - linkedSum) };
}

/** 该单据已被别的凭证占用多少（排除当前 voucherId）；已消失凭证的残留关系不占额 */
function docRemainOf(db, oaId, excludeVoucherId, docAmountCents) {
  const row = db.prepare(`SELECT IFNULL(SUM(IFNULL(r.allocation_cents, o.amount_cents)),0) s
      FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id
      JOIN ncc_voucher v ON v.id=r.voucher_id
     WHERE r.oa_id=? AND r.voucher_id<>? AND v.vanished_at IS NULL`).get(oaId, excludeVoucherId);
  const used = Number(row.s || 0);
  return { used, remain: Math.max(0, Number(docAmountCents || 0) - used) };
}

/** NCC 侧已删除的凭证：照抄 2.1 assertNotVanished（0016_voucher_vanished） */
function assertNotVanished(v, action) {
  if (!v || !v.vanished_at) return;
  throw err('VOUCHER_VANISHED',
    `这张凭证（${v.period} 期 ${v.voucher_no} 号）在 NCC 里已删除（${v.vanished_at} 同步发现），不能再${action}。`
    + '请先到 NCC 确认该凭证是否恢复（恢复后下次同步会自动重新显示）；确实不需要了就别再处理它。');
}

function roleOfVoucher(db, voucherId, R) {
  const lines = db.prepare(`SELECT subject_path, subject_code, subject_name, debit_cents, credit_cents
    FROM ncc_voucher_line WHERE voucher_id=?`).all(voucherId);
  return N.subjectRole.voucherRole(lines, R);
}

/** 只读重算预演（不落库），失败不阻断主写入——与 oa.js 的 recalcPreviewSafe 同一思路 */
function recalcPreviewSafe(docIds) {
  try {
    return require('../app/queries/statusModel').recalcPreview({ docIds: docIds.map(Number) });
  } catch (e) {
    return { error: e.message };
  }
}

/** 写完关系后真正落库重算（阶段 A+B+C，复用 sync.js，不重新发明）；失败不阻断已完成的主写入，只记录错误 */
function recalcApplySafe(docIds) {
  try {
    return require('./sync').recalc({ docIds: docIds.map(Number), apply: true });
  } catch (e) {
    return { error: e.message, note: '关系已保存成功；状态重算本身失败，不回滚已保存的关系，需人工核查' };
  }
}

// ──────────────────────────── link-oa：挂单据（分摊占用） ────────────────────────────

function linkOa({ params, body }) {
  const id = posInt(params.id, '凭证 id');
  const b = body || {};
  const apply = b.apply === true;
  const force = b.force === true;
  const R = cfgRules();

  const outcome = withWriteTx((db) => {
    const v = db.prepare('SELECT * FROM ncc_voucher WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在：${id}`);
    assertNotVanished(v, '关联单据');

    const oaId = posInt(b.oaId, 'oaId');
    const oa = db.prepare('SELECT id, doc_no, title, amount_cents, project, process_type FROM oa_document WHERE id=?').get(oaId);
    if (!oa) throw err('NOT_FOUND', `单据不存在：${oaId}`);
    if (oa.project && oa.project !== v.book) {
      throw err('PARAM_INVALID', `单据账簿（${oa.project}）与凭证账簿（${v.book}）不一致，不能挂接`);
    }

    const role = roleOfVoucher(db, id, R);
    const exists = db.prepare('SELECT id FROM oa_voucher_relation WHERE oa_id=? AND voucher_id=?').get(oaId, id);

    const docAmount = Number(oa.amount_cents || 0);
    const { used: docUsed, remain: docRemain } = docRemainOf(db, oaId, id, docAmount);
    const debit = Number(v.debit_cents || 0);
    const gap = Number(v.oa_gap_cents || 0);
    const { linkedSum: vLinkedSum, remain: vRemain } = voucherRemain(db, id, oaId, debit, gap);

    const requested = b.allocationCents == null || b.allocationCents === '' ? null : Math.round(Number(b.allocationCents));
    let allocCents = null; let mode = null; let needsChoice = false;
    if (vRemain <= 2 && !exists) {
      // 本凭证已经挂满，交给下面的 blocker 说清楚
    } else if (requested != null && Number.isFinite(requested)) {
      allocCents = requested;
      mode = b.mode || (requested >= docAmount - 2 ? 'full' : 'split');
    } else if (docRemain > vRemain + 2) {
      needsChoice = true;
    } else {
      allocCents = docRemain;
      mode = docRemain >= docAmount - 2 ? 'full' : 'split';
    }

    const blockers = [];
    if (role.expected.length && !role.expected.includes(oa.process_type)) {
      blockers.push({
        code: 'VOUCHER_ROLE_MISMATCH',
        message: `本凭证属于「${N.labels.role(role.role, R)}」类（借方科目：${role.costSubjects.join('、') || '往来/资金'}），`
          + `按科目口径应当挂 ${role.expected.map(t => `「${N.labels.processType(t, R)}」`).join('、')}，而这张单据是「${N.labels.processType(oa.process_type, R)}」`,
      });
    }
    if (exists) {
      blockers.push({ code: 'OA_ALREADY_LINKED', message: '这张单据已经挂在本凭证上了' });
    } else if (vRemain <= 2) {
      blockers.push({ code: 'VOUCHER_OA_FULL', message: `本凭证借方 ${yuan(debit)} 已被单据占满（已挂 ${yuan(vLinkedSum)}，已核实差额 ${yuan(gap)}），不能再挂；如需换单请先解绑` });
    } else if (needsChoice) {
      blockers.push({
        code: 'ALLOCATION_REQUIRED',
        message: `单据 ${yuan(docAmount)} 比本凭证还能挂的 ${yuan(vRemain)} 大，请选择：拆分记账（本次挂 ${yuan(vRemain)}，余 ${yuan(docRemain - vRemain)} 留待其他凭证）或按实际审批金额挂 ${yuan(docRemain)}`,
      });
    } else if (allocCents != null && allocCents <= 0) {
      blockers.push({ code: 'ALLOCATION_INVALID', message: '本次占用金额必须大于 0' });
    } else if (allocCents != null && allocCents > docRemain + 2) {
      blockers.push({ code: 'OA_DOC_EXCEED', message: `本次占用 ${yuan(allocCents)} 超过该单据可挂余额 ${yuan(docRemain)}` });
    } else if (allocCents != null && allocCents > vRemain + 2) {
      blockers.push({ code: 'VOUCHER_AMOUNT_EXCEED', message: `本次占用 ${yuan(allocCents)} 超过本凭证还能挂的 ${yuan(vRemain)}` });
    }

    // 2026-12-15（3 处防重复拦截 ②）：本次挂单会把单据挂满（占用 = 单据余额）时，若同单还有未完成草稿
    //   （draft/exported，不含已写入的 entered / 已作废的 cancelled），返回告警并建议作废——草稿再写入 NCC 会重复记账。
    const warnings = [];
    let openDrafts = [];
    const wouldFill = !exists && allocCents != null && allocCents > 0 && docRemain > 0 && allocCents >= docRemain - 2;
    if (wouldFill) {
      openDrafts = db.prepare(`SELECT id, draft_no, status, source_type, total_debit_cents FROM voucher_draft
          WHERE oa_id=? AND status IN ('draft','exported') ORDER BY id`).all(oaId);
      if (openDrafts.length) {
        warnings.push(`单据 ${oa.doc_no} 将被本凭证挂满（本次占用 ${yuan(allocCents)}，单据余额 ${yuan(docRemain)}），但同单还有未完成草稿 ${openDrafts.map(x => `${x.draft_no}（${x.status}，借方 ${yuan(x.total_debit_cents)}）`).join('、')}：草稿再写入 NCC 会重复记账，建议先到「凭证草稿」作废`);
      }
    }

    const preview = {
      apply, voucherId: id, voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
      oaId, docNo: oa.doc_no, docType: oa.process_type, alreadyLinked: !!exists,
      role: role.role, expected: role.expected, needInvoice: role.needInvoice,
      amount: {
        voucherCents: debit, voucherGapCents: gap, voucherLinkedCents: vLinkedSum, voucherRemainCents: vRemain,
        docCents: docAmount, docUsedCents: docUsed, docRemainCents: docRemain, allocationCents: allocCents, mode,
      },
      needsChoice, suggestions: needsChoice ? { splitCents: vRemain, fullCents: docRemain } : null,
      blockers: force ? [] : blockers, forced: force && blockers.length > 0,
      warnings,
      openDrafts: openDrafts.map(x => ({ id: x.id, draftNo: x.draft_no, status: x.status, sourceType: x.source_type, totalDebitCents: x.total_debit_cents })),
      suggestCancelDrafts: openDrafts.map(x => x.id),
    };
    if (exists) { preview.unchanged = true; return preview; }
    if (blockers.length && !force) return preview;
    if (!apply) return preview;

    const finalAlloc = allocCents == null ? docRemain : allocCents;
    const finalMode = mode || (finalAlloc >= docAmount - 2 ? 'full' : (finalAlloc <= 0 ? 'overflow' : 'split'));
    const ts = now();
    const operator = b.operator || 'web';
    db.prepare(`INSERT INTO oa_voucher_relation
        (oa_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,confirmed_by,confirmed_at,allocation_cents,allocation_mode,created_at,updated_at)
      VALUES (?,?, 'manual', 100, ?, ?, 1, ?, ?, ?, ?, ?, ?)`)
      .run(oaId, id, force ? 'api_forced' : 'api', N.subjectRole.VERSION, operator, ts, finalAlloc, finalMode, ts, ts);
    logOperation(db, {
      operationType: 'link_voucher', objectType: 'voucher', objectId: id,
      before: null,
      after: { oaId, docNo: oa.doc_no, allocationCents: finalAlloc, mode: finalMode, forced: force, blockers: blockers.map(x => x.code) },
      operator,
    });
    preview.allocationCents = finalAlloc;
    preview.written = true;
    preview.writtenOaId = oaId;
    return preview;
  });

  if (outcome.written) {
    outcome.recalc = recalcApplySafe([outcome.writtenOaId]);
  }
  return outcome;
}

// ──────────────────────────── oa-gap：核实差额 ────────────────────────────

function oaGap({ params, body }) {
  const id = posInt(params.id, '凭证 id');
  const b = body || {};
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const v = db.prepare('SELECT * FROM ncc_voucher WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在：${id}`);
    assertNotVanished(v, '核实差额');

    const debit = Number(v.debit_cents || 0);
    const row = db.prepare(`SELECT IFNULL(SUM(IFNULL(r.allocation_cents, o.amount_cents)),0) s
      FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id WHERE r.voucher_id=?`).get(id);
    const linkedSum = Number(row.s || 0);
    const maxGap = Math.max(0, debit - linkedSum);
    const cents = Math.max(0, Math.round(Number(b.cents || 0)));
    if (cents > maxGap + 2) {
      throw err('PARAM_INVALID', `差额 ${yuan(cents)} 大于未覆盖金额 ${yuan(maxGap)}（借方 ${yuan(debit)} − 已挂 ${yuan(linkedSum)}）`);
    }

    const preview = {
      apply, voucherId: id, voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
      debitCents: debit, linkedCents: linkedSum, gapCents: cents, note: b.note || null,
      afterShortCents: Math.max(0, debit - linkedSum - cents),
    };
    if (!apply) return preview;

    const operator = b.operator || 'web';
    const ts = now();
    db.prepare('UPDATE ncc_voucher SET oa_gap_cents=?, oa_gap_note=?, updated_at=? WHERE id=?')
      .run(cents, b.note || null, ts, id);
    logOperation(db, {
      operationType: 'voucher_oa_gap', objectType: 'voucher', objectId: id,
      before: { gapCents: Number(v.oa_gap_cents || 0) }, after: { gapCents: cents, note: b.note || null },
      operator,
    });
    return preview;
  });
}

// ──────────────────────────── unlink-oa：解绑单据 ────────────────────────────

function unlinkOa({ params, body }) {
  const id = posInt(params.id, '凭证 id');
  const b = body || {};
  const oaId = posInt(b.oaId, 'oaId');
  const apply = b.apply === true;

  const outcome = withWriteTx((db) => {
    const rel = db.prepare('SELECT * FROM oa_voucher_relation WHERE oa_id=? AND voucher_id=?').get(oaId, id);
    if (!rel) throw err('NOT_FOUND', '该单据未挂在此凭证上');
    const oa = db.prepare('SELECT doc_no FROM oa_document WHERE id=?').get(oaId) || {};
    const preview = { apply, voucherId: id, oaId, docNo: oa.doc_no || null, relation: rel };
    if (!apply) return preview;

    const operator = b.operator || 'web';
    db.prepare('DELETE FROM oa_voucher_relation WHERE id=?').run(rel.id);
    logOperation(db, {
      operationType: 'unlink_voucher', objectType: 'voucher', objectId: id,
      before: { oaId, docNo: oa.doc_no, matchedBy: rel.matched_by }, after: null, operator,
    });
    preview.written = true;
    preview.writtenOaId = oaId;
    return preview;
  });

  if (outcome.written) {
    outcome.recalc = recalcApplySafe([outcome.writtenOaId]);
  }
  return outcome;
}

// ──────────────────────────── unlink-invoice：解绑发票 ────────────────────────────

/**
 * 解除「发票↔凭证」关系。与 2.1 的差异见模块头注释第 2 条：recalc 改为按本次波及单据
 * id 做只读预演（而不是 2.1 的全库 apply:false 预演），因为 3.0 的 sync.recalc 不支持
 * 不传 docIds 的全量模式（阶段 D 已排除，详见 backend/localwrite/sync.js）。
 */
function unlinkInvoice({ params, body }) {
  const id = posInt(params.id, '凭证 id');
  const b = body || {};
  const invoiceId = posInt(b.invoiceId, 'invoiceId');
  const apply = b.apply === true;
  const detachDoc = b.detachDoc !== false;

  const outcome = withWriteTx((db) => {
    const rel = db.prepare('SELECT * FROM invoice_voucher_relation WHERE invoice_id=? AND voucher_id=?').get(invoiceId, id);
    if (!rel) throw err('NOT_FOUND', '该发票未挂在此凭证上');
    const inv = db.prepare('SELECT invoice_no FROM invoice WHERE id=?').get(invoiceId) || {};
    const docLinks = db.prepare(`SELECT r.id, r.oa_id, r.relation_source, d.doc_no, d.process_type
        FROM oa_invoice_relation r
        JOIN oa_voucher_relation ovr ON ovr.oa_id = r.oa_id
        JOIN oa_document d ON d.id = r.oa_id
       WHERE ovr.voucher_id=? AND r.invoice_id=?`).all(id, invoiceId);

    const preview = {
      apply, voucherId: id, invoiceId, invoiceNo: inv.invoice_no || null, detachDoc,
      docLinks: docLinks.map(x => ({ oaId: x.oa_id, docNo: x.doc_no, source: x.relation_source })),
      note: detachDoc
        ? (docLinks.length ? '同时解除单据↔发票关系，刷新不会被自动补回' : '单据侧没有这张票的关系，只删凭证关系')
        : '仅删凭证关系：该单据仍挂这张票，下次状态重算会被 link-sync 自动补回',
    };
    if (!apply) return preview;

    const operator = b.operator || 'web';
    db.prepare('DELETE FROM invoice_voucher_relation WHERE id=?').run(rel.id);
    if (detachDoc) {
      for (const d of docLinks) db.prepare('DELETE FROM oa_invoice_relation WHERE id=?').run(d.id);
    }
    logOperation(db, {
      operationType: 'unlink_invoice', objectType: 'voucher', objectId: id,
      before: { invoiceId, invoiceNo: inv.invoice_no, docLinks: docLinks.map(x => x.doc_no) },
      after: { detachDoc, removedDocLinks: detachDoc ? docLinks.length : 0 },
      operator,
    });
    preview.removedDocLinks = detachDoc ? docLinks.length : 0;
    preview.written = true;
    preview.writtenOaIds = [...new Set(docLinks.map(x => Number(x.oa_id)))];
    return preview;
  });

  if (outcome.written && outcome.writtenOaIds && outcome.writtenOaIds.length) {
    outcome.recalcPreview = recalcPreviewSafe(outcome.writtenOaIds);
  }
  return outcome;
}

// ──────────────────────────── oa-exempt：声明无流程 ────────────────────────────

function oaExempt({ params, body }) {
  const id = posInt(params.id, '凭证 id');
  const b = body || {};
  const apply = b.apply === true;
  const R = cfgRules();

  return withWriteTx((db) => {
    const v = db.prepare('SELECT * FROM ncc_voucher WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在：${id}`);
    const exempt = b.exempt === false ? 0 : 1;
    const already = Number(v.oa_exempt || 0) === 1;
    if (!exempt && !already) throw err('PARAM_INVALID', '本凭证没有「无流程」声明，不需要撤销');
    if (exempt) assertNotVanished(v, '声明「本凭证无流程」');
    const note = b.note ? String(b.note).slice(0, 200) : null;
    const role = roleOfVoucher(db, id, R);
    const invCount = Number((db.prepare('SELECT COUNT(*) c FROM invoice_voucher_relation WHERE voucher_id=?').get(id) || {}).c || 0);
    const docCount = Number((db.prepare('SELECT COUNT(*) c FROM oa_voucher_relation WHERE voucher_id=?').get(id) || {}).c || 0);

    const preview = {
      apply, voucherId: id, exempt: exempt === 1, exemptBefore: already,
      voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
      role: role.role, needInvoice: role.needInvoice, linkedInvoices: invCount, linkedDocs: docCount,
      note: exempt
        ? (role.needInvoice ? '声明无流程后：OA 环节放行，但借方是成本费用科目，仍会停在「待上传发票」' : '声明无流程后：该凭证不再要求关联 OA 单据')
        : ('撤销后回到「待关联单据」' + (invCount > 0 ? `；已挂的 ${invCount} 张发票保留、不会解绑` : '')),
    };
    if (!apply) return preview;

    const operator = b.operator || 'web';
    const ts = now();
    db.prepare(`UPDATE ncc_voucher SET oa_exempt=?, oa_exempt_note=?, oa_exempt_by=?, oa_exempt_at=?, updated_at=? WHERE id=?`)
      .run(exempt, exempt ? note : null, exempt ? operator : null, exempt ? ts : null, ts, id);
    logOperation(db, {
      operationType: exempt ? 'voucher_oa_exempt' : 'voucher_oa_exempt_undo',
      objectType: 'voucher', objectId: id,
      before: { oa_exempt: Number(v.oa_exempt || 0), note: v.oa_exempt_note || null },
      after: { oa_exempt: exempt, note: exempt ? note : null, keptInvoices: exempt ? 0 : invCount },
      operator,
    });
    return preview;
  });
}

// ──────────────────────────── manual-close：人工核实闭环 ────────────────────────────

function manualClose({ params, body }) {
  const id = posInt(params.id, '凭证 id');
  const b = body || {};
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const v = db.prepare('SELECT * FROM ncc_voucher WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在：${id}`);
    const closed = b.closed === false ? 0 : 1;
    const already = Number(v.manual_closed || 0) === 1;
    if (!closed && !already) throw err('PARAM_INVALID', '本凭证没有「人工核实」标记，不需要撤销');
    if (closed) assertNotVanished(v, '标记人工核实闭环');
    const note = b.note ? String(b.note).trim().slice(0, 200) : '';
    if (closed && apply && !note) throw err('PARAM_INVALID', '请填写核实说明（写明票与凭证为什么对不上、依据是什么）');

    const preview = {
      apply, voucherId: id, closed: closed === 1, alreadyClosed: already,
      voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`, summary: v.summary || null,
      note: closed ? '标记后该凭证不再校验票额' : '撤销后回到按规则判定',
    };
    if (!apply) return preview;

    const operator = b.operator || 'web';
    const ts = now();
    db.prepare(`UPDATE ncc_voucher SET manual_closed=?, manual_close_note=?, manual_close_by=?, manual_close_at=?, updated_at=? WHERE id=?`)
      .run(closed, closed ? note : null, closed ? operator : null, closed ? ts : null, ts, id);
    logOperation(db, {
      operationType: closed ? 'voucher_manual_close' : 'voucher_manual_close_undo',
      objectType: 'voucher', objectId: id,
      before: { manual_closed: Number(v.manual_closed || 0), note: v.manual_close_note || null },
      after: { manual_closed: closed, note: closed ? note : null },
      operator,
    });
    return preview;
  });
}

// ──────────────────────────── 草稿：保存手改 / 作废 / 绑定 PK ────────────────────────────

/** 行归一化（纯函数，照抄 2.1 savedLines）：金额允许为负（冲红） */
function savedLines(incoming, book, db) {
  return (incoming || []).map((l, i) => {
    const amount = l.amountCents != null ? Number(l.amountCents)
      : (l.side === 'debit' ? Number(l.debitCents || l.debit || 0) : Number(l.creditCents || l.credit || 0));
    const side = l.side === 'credit' || (l.debitCents == null && l.creditCents != null && Number(l.creditCents) > 0) ? 'credit' : 'debit';
    const code = String(l.subjectCode || '').trim();
    let subjectName = l.subjectName || null;
    if (code) {
      const ref = db.prepare("SELECT name FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?").get(book, code);
      if (ref && ref.name) subjectName = ref.name;
    }
    return {
      no: i + 1, side, subjectCode: code, subjectName,
      summary: String(l.summary || ''), amountCents: Math.round(amount || 0),
      aux: l.aux || {}, cf: l.cf || null,
      cfAmountCents: l.cfAmountCents == null ? null : Math.round(Number(l.cfAmountCents) || 0),
      oaId: l.oaId || null, invoiceIds: l.invoiceIds || [], kind: l.kind || null, manual: true,
    };
  }).filter(l => l.subjectCode || l.amountCents !== 0);
}

/**
 * 2026-12-09：分录级精简快照，写入 operation_log 供「人工改了什么」可还原。
 * 只取人真正会改的三要素（科目/方向金额/辅助核算）+ 摘要，不存 oaId/invoiceIds/cf 等长字段，
 * 控制日志体积：单行约 70–90 字节，5–18 行凭证 ≈ 350–1600 字节。
 */
function briefLines(arr) {
  return (arr || []).map(l => {
    const o = { no: l.no || null, side: l.side || null, code: l.subjectCode || null, amt: l.amountCents == null ? null : l.amountCents };
    if (l.aux && Object.keys(l.aux).length) o.aux = l.aux;
    if (l.summary) o.sum = String(l.summary).slice(0, 60);
    return o;
  });
}

/**
 * 局部校验（本地缓存版，不现查 NCC）——见模块头注释第 3 条。
 * 对应 2.1 validateLines 的 7 项检查里，纯局部能算的 1/4/5/7 项照抄语义；
 * 2/3 项（科目/辅助核算）收窄为"只认本地 ncc_ref 缓存，未命中降级为 warning"；
 * 第 6 项（期间可用）与 2.1 一致，离线不判，固定 skipped。
 */
function validateLinesLocal(db, { book, lines, docs, draftId, draftMeta, sourceType }) {
  const checks = []; const blockers = []; const warnings = [];
  const L = lines || [];
  const debit = L.reduce((s, l) => s + (l.side === 'debit' ? Number(l.amountCents || 0) : 0), 0);
  const credit = L.reduce((s, l) => s + (l.side === 'credit' ? Number(l.amountCents || 0) : 0), 0);

  const balOk = Math.abs(debit - credit) <= 2;
  checks.push({ no: 1, code: 'not_balanced', label: '借贷平衡', pass: balOk, detail: `借 ${yuan(debit)} / 贷 ${yuan(credit)}` });
  if (!balOk) blockers.push({ code: 'not_balanced', message: `借贷不平衡：借 ${yuan(debit)} / 贷 ${yuan(credit)}` });

  const codes = [...new Set(L.map(l => l.subjectCode).filter(Boolean))];
  const noPk = codes.filter(c => !db.prepare("SELECT 1 x FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?").get(book, c));
  checks.push({
    no: 2, code: 'subject_not_in_book', label: '科目本地缓存可查', pass: noPk.length === 0,
    detail: noPk.length ? `本地缓存缺科目 ${noPk.join(',')}（3.0 不联网现查，如确认账簿里有，请到 2.1 现查刷新 ncc_ref 后重试）` : '全部可查',
  });
  if (noPk.length) warnings.push({ code: 'subject_not_in_book_local', message: `以下科目在本地缓存查不到，写入 NCC 前请人工核实是否存在：${noPk.join('、')}` });

  const auxMiss = [];
  const AUX_REF_TYPE = { person: 'staff', team: 'team', project: 'project', counterparty: 'customer' };
  for (const l of L) {
    for (const [kind, refType] of Object.entries(AUX_REF_TYPE)) {
      const val = (l.aux || {})[kind];
      if (!val) continue;
      if (!auxHitLocal(db, refType, val)) auxMiss.push(`${l.subjectCode || '?'} ${kind}=${val}`);
    }
  }
  // 2026-12-11：该挂「项目」却空着的行（正常已被 fillProjectAux 补上；走到这里是本账簿取不到默认项目名）
  const projEmpty = [];
  for (const [i, l] of L.entries()) {
    if (!l.subjectCode) continue;
    if (String((l.aux || {}).project || '').trim()) continue;
    if (needsProject(db, book, l.subjectCode)) projEmpty.push(`第 ${i + 1} 行 ${l.subjectCode}`);
  }
  checks.push({
    no: 3, code: 'aux_missing', label: '辅助核算本地缓存可查',
    pass: auxMiss.length === 0 && projEmpty.length === 0, skipped: false,
    detail: auxMiss.length ? `本地缓存查不到：${auxMiss.slice(0, 5).join('；')}（3.0 不联网现查）`
      : (projEmpty.length ? `缺项目辅助：${projEmpty.join('、')}（本账簿取不到默认项目名，请手工填项目档案）` : '全部可查'),
  });
  if (auxMiss.length) warnings.push({ code: 'aux_unverified_local', message: `以下辅助核算档案本地缓存查不到，写入 NCC 前请人工核对与 NCC 存档一致：${auxMiss.slice(0, 5).join('；')}` });
  if (projEmpty.length) warnings.push({ code: 'project_missing', message: `${projEmpty.join('、')} 的科目在 NCC 配了「项目」辅助，但行上没填、本账簿也没有默认项目名——写入 NCC 会被拒（10023），请手工填项目档案` });

  const docSum = (docs || []).reduce((s, d) => s + Number(d.amountCents || d.amount_cents || 0), 0);
  const diff = debit - docSum;
  const tieOk = Math.abs(diff) <= 2;
  checks.push({ no: 4, code: 'amount_tie', label: '金额与单据勾稽', pass: tieOk, skipped: !(docs || []).length,
    detail: (docs || []).length ? `借 ${yuan(debit)} vs 单据 ${yuan(docSum)}，差 ${yuan(diff)}` : '无单据信息' });
  if ((docs || []).length && !tieOk) warnings.push({ code: 'amount_tie', message: `凭证借方比单据合计多/少 ${yuan(Math.abs(diff))}，请确认（补助、尾差或漏票）` });

  const vatLine = L.filter(l => String(l.subjectCode) === '222115').reduce((s, l) => s + Number(l.amountCents || 0), 0);
  const invIds = [...new Set(L.flatMap(l => l.invoiceIds || []))].map(Number);
  let dedExpect = null;
  if (invIds.length) {
    const ph = invIds.map(() => '?').join(',');
    const row = db.prepare(`SELECT SUM(deductible_cents) s FROM invoice WHERE id IN (${ph})`).get(...invIds);
    dedExpect = row && row.s != null ? Number(row.s) : 0;
  }
  const dedOk = dedExpect == null ? null : Math.abs(vatLine - dedExpect) <= 2;
  checks.push({ no: 5, code: 'deduction_mismatch', label: '抵扣额一致', pass: dedOk === true, skipped: dedOk == null,
    detail: dedExpect == null ? '无发票信息' : `222115 ${yuan(vatLine)} vs 易税 ${yuan(dedExpect)}` });
  if (dedOk === false) blockers.push({ code: 'deduction_mismatch', message: `进项税行 ${yuan(vatLine)} ≠ 易税抵扣额合计 ${yuan(dedExpect)}（抵扣额只能来自易税，不许自算）` });

  checks.push({ no: 6, code: 'period_open', label: '期间未结账', pass: false, skipped: true, detail: '写入时由 NCC 校验，离线不预判' });

  const dupMsg = [];
  const curSlot = invoiceGroupSlot(draftMeta, sourceType);
  for (const d of (docs || [])) {
    const oaId = d.oaId || d.oa_id;
    if (!oaId) continue;
    const open = db.prepare(`SELECT draft_no, source_type, meta_json FROM voucher_draft
        WHERE oa_id=? AND status IN ('draft','exported','entered') AND status<>'cancelled' AND id<>?`).all(oaId, draftId || -1)
      // 开票一单两张（开票 group=invoice + 应承担税金 group=tax），分组分槽：同组才算重复
      .filter(x => {
        if (!curSlot) return true;
        const slot = invoiceGroupSlot(parseJsonSafe(x.meta_json, {}), x.source_type);
        return !slot || slot === curSlot;
      });
    if (open.length) dupMsg.push(`${d.docNo || d.doc_no || oaId} → ${open.map(x => x.draft_no).join(',')}`);
  }
  checks.push({ no: 7, code: 'draft_duplicate', label: '无重复草稿', pass: dupMsg.length === 0, detail: dupMsg.join('；') || '无' });
  if (dupMsg.length) blockers.push({ code: 'draft_duplicate', message: `单据已有其他草稿：${dupMsg.join('；')}` });

  // 8 现金流与凭证匹配（2026-12-11 用户第 2 条）
  //
  // 场景：生成草稿时模板给的科目需要现金流量，用户人工判断后把科目换成了不需要现金流的
  //   （013 贷方由银行类改成 11220307 应收账款-代付款）。分录换了，行上生成时带的现金流项目却还在 →
  //   写入时 NCC 才报「现金流量本币金额分析错误」，用户只能靠猜。
  //   与网关 builders/ncc.js#F-235 同口径（货币资金=fond 角色，来自 subject-role.json），
  //   但提前到「保存并校验」这一步，保存时就红给用户看。
  const cfLines = L.filter(l => l.cf);
  if (cfLines.length) {
    const R = cfgRules();
    const fundRole = (R.subjectRole && R.subjectRole.fundRole) || 'fund';
    // 2026-12-22：改为净额一致（原只看「贷方有货币资金」只覆盖付款）：
    //   现金流净额＝贷方行挂的收到现金 − 借方行挂的支付现金；货币资金净额＝货币资金科目借方 − 贷方。
    //   收款凭证（借 100501 内行存款+管理费 QAW / 贷 11220301 应收 QAS）两边相等即可通过；
    //   013 代付（借 QAW / 贷 11220307，无货币资金）两边不等，照旧拦截。
    const moneyNet = L.reduce((s, l) => {
      if (N.subjectRole.roleOfCode(l.subjectCode, R) !== fundRole) return s;
      const a = Number(l.amountCents) || 0;
      return s + (l.side === 'debit' ? a : -a);
    }, 0);
    const cfNet = cfLines.reduce((s, l) => {
      const a = l.cfAmountCents != null ? Math.abs(Number(l.cfAmountCents) || 0) : Math.abs(Number(l.amountCents) || 0);
      return s + (l.side === 'credit' ? a : -a);
    }, 0);
    const cfOk = moneyNet === cfNet;
    const cfNames = [...new Set(cfLines.map(l => {
      const it = (R.cashflow && R.cashflow.items || {})[l.cf];
      return it ? `「${it.item}」` : l.cf;
    }))].join('、');
    const lineNos = cfLines.map(l => l.no || (L.indexOf(l) + 1)).join('、');
    checks.push({
      no: 8, code: 'cf_needs_fund', label: '现金流与凭证匹配', pass: cfOk, skipped: false,
      detail: cfOk ? '现金流净额与货币资金净额一致'
        : `第 ${lineNos} 行挂了现金流${cfNames}（净额 ${yuan(cfNet)}），与货币资金净额 ${yuan(moneyNet)} 不一致（贷方可能没有货币资金科目，或贷方挂的金额对不上）`,
    });
    if (!cfOk) {
      blockers.push({
        code: 'cf_needs_fund',
        message: `第 ${lineNos} 行还挂着现金流${cfNames}，但现金流净额 ${yuan(cfNet)} ≠ 货币资金净额 ${yuan(moneyNet)}——写入 NCC 会报「现金流量本币金额分析错误」。若是代付/冲往来或改过科目后已不是现金收付，请把该行的现金流项目改成「无」再保存。`,
      });
    }
  }

  // 9 应付账款末级方向（2026-12-30）：借..02 付款额 / 贷..01 结算额，反向即串科目（voucher-check.json#leafSideRule）
  const leafBad = N.voucher.leafSideIssues(L, cfgRules());
  if (leafBad.length) {
    const leafMsg = leafBad.slice(0, 4).map(x => `第 ${x.lineNo} 行 ${x.code} ${x.side === 'debit' ? '借方' : '贷方'}应为「${x.expectName}」(${x.expected})，实为「${x.actualName}」(${x.actual})`).join('；');
    blockers.push({ code: 'leaf_side_mismatch', message: `应付账款末级科目方向串了：${leafMsg}。付款凭证借方记付款额、结算凭证贷方记结算额，不能记到另一个末级；如确为退款/红字冲回，请在摘要注明。` });
    checks.push({ no: 9, code: 'leaf_side_mismatch', label: '应付账款末级方向正确', pass: false, detail: leafMsg });
  } else {
    checks.push({ no: 9, code: 'leaf_side_mismatch', label: '应付账款末级方向正确', pass: true, detail: '借付款额 / 贷结算额，无反向' });
  }

  return { ok: blockers.length === 0, checks, blockers, warnings, version: 'voucher-draft-save-v3-local', at: now() };
}

function parseJsonSafe(s, dft) { if (!s) return dft; try { return JSON.parse(s); } catch (e) { return dft; } }

/** 开票流程一单两张（group=invoice 开票 / tax 应承担税金）：查重按槽位分组，同槽才冲突 */
function invoiceGroupSlot(meta, sourceType) {
  if (!meta || meta.mode !== 'invoice') return null;
  if (meta.group === 'invoice' || meta.group === 'tax') return meta.group;
  if (sourceType === 'invoice_tax') return 'tax';
  if (sourceType === 'invoice_oa') return 'invoice';
  return 'invoice';
}

/** 保存手改（PUT /api/vouchers/drafts/:id）——局部校验版，见模块头注释第 3 条 */
function saveDraft({ params, body }) {
  const id = posInt(params.id, '草稿 id');
  const b = body || {};
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const d = db.prepare('SELECT * FROM voucher_draft WHERE id=?').get(id);
    if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
    if (!['draft', 'exported'].includes(d.status)) throw err('DRAFT_LOCKED', `草稿状态 ${d.status} 不允许编辑`);

    const meta = parseJsonSafe(d.meta_json, {});
    const incoming = Array.isArray(b.lines) ? b.lines : parseJsonSafe(d.lines_json, []);
    const lines = savedLines(incoming, d.book, db);
    // 2026-12-11（用户）：按账簿默认补「项目」辅助（一账簿一项目）。只补该科目 NCC 真配了 0010 且行上为空的，
    // 前端换科目/加行后保存也不会丢；已填的（含人工改过的）一律不动。
    const projFill = fillProjectAux(db, d.book, lines);
    // 2026-12-27：保存前按货币资金净额重算/补齐现金流分析（改科目/改方向/改金额后 cf 不再对得上，
    //   不修就写入 NCC 报「现金流量本币金额分析错误」）。保留人工已选合法编码，方向不对的清除重挂。
    const cfFix = N.cashflow.apply(lines, {}, cfgRules());
    const voucherDate = String(b.voucherDate || d.voucher_date || now().slice(0, 10)).slice(0, 10) || null;
    const period = voucherDate ? voucherDate.slice(0, 7) : d.period;
    const fiscalYear = voucherDate ? Number(voucherDate.slice(0, 4)) : d.fiscal_year;
    const docs = meta.docs || [];
    const validation = validateLinesLocal(db, { book: d.book, lines, docs, draftId: d.id, draftMeta: meta, sourceType: d.source_type });
    if (Array.isArray(validation.warnings)) {
      for (const m of (cfFix.messages || [])) validation.warnings.push({ code: 'cashflow_auto', message: m });
    }

    const debit = lines.reduce((s, l) => s + (l.side === 'debit' ? l.amountCents : 0), 0);
    const credit = lines.reduce((s, l) => s + (l.side === 'credit' ? l.amountCents : 0), 0);
    const summary = b.summary != null ? String(b.summary) : d.summary;
    const attachment = b.attachment != null ? Number(b.attachment) : d.attachment;

    const preview = {
      apply, draftId: id, draftNo: d.draft_no, status: d.status,
      before: { summary: d.summary, totalDebitCents: d.total_debit_cents, totalCreditCents: d.total_credit_cents, lineCount: parseJsonSafe(d.lines_json, []).length },
      after: { summary, totalDebitCents: debit, totalCreditCents: credit, lineCount: lines.length },
      validation, warnings: validation.warnings,
      // 2026-12-11：项目辅助按账簿默认补了哪些行（前端在标题栏提示一句，别让人以为是丢数据）
      auxAutoFilled: projFill.filled,
      defaultProject: projFill.project,
      scopeNote: '局部校验：科目/辅助核算只认本地缓存（ncc_ref），未命中降级为 warning，不联网现查 NCC——见模块头注释',
    };
    if (!apply) return preview;

    const ts = now();
    const newMeta = { ...meta, editedAt: ts, editedBy: b.operator || 'web', manual: true };
    db.prepare(`UPDATE voucher_draft SET voucher_date=?, period=?, fiscal_year=?, summary=?, attachment=?,
        total_debit_cents=?, total_credit_cents=?, lines_json=?, validation_json=?, meta_json=?, updated_at=?
      WHERE id=?`)
      .run(voucherDate, period, fiscalYear, summary, attachment, debit, credit,
        JSON.stringify(lines), JSON.stringify(validation), JSON.stringify(newMeta), ts, id);
    const prevLines = parseJsonSafe(d.lines_json, []);
    logOperation(db, {
      operationType: 'draft.save', objectType: 'voucher_draft', objectId: String(id),
      // 2026-12-09：保留原有字段名与含义（summary/totalDebitCents/debit/credit/lines=数量/ok）以免旧消费方受影响；
      // 新增 lineDetail 存分录级精简快照，使「人把哪一行科目/金额/辅助改成了什么」可事后还原（此前 227/236 次改动无 before 记录）。
      before: { summary: d.summary, totalDebitCents: d.total_debit_cents, lineCount: prevLines.length, lineDetail: briefLines(prevLines) },
      after: { summary, debit, credit, lines: lines.length, ok: validation.ok, lineDetail: briefLines(lines) },
      operator: b.operator || 'web',
    });
    preview.ok = validation.ok;
    return preview;
  });
}

/** 作废草稿（POST /api/vouchers/drafts/:id/cancel）；与 2.1 的差异：3.0 统一加 apply 门槛（见模块头注释风格，照抄已落地 9 个接口的约定） */
function cancelDraft({ params, body }) {
  const id = posInt(params.id, '草稿 id');
  const b = body || {};
  const apply = b.apply === true;

  return withWriteTx((db) => {
    const d = db.prepare('SELECT * FROM voucher_draft WHERE id=?').get(id);
    if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
    if (d.status === 'entered') throw err('DRAFT_LOCKED', '已写入 NCC 的草稿不能作废（需先在 NCC 删除凭证）');
    const already = d.status === 'cancelled';

    const preview = { apply, draftId: id, draftNo: d.draft_no, before: { status: d.status }, after: { status: 'cancelled' }, alreadyCancelled: already };
    if (!apply || already) return preview;

    const ts = now();
    db.prepare("UPDATE voucher_draft SET status='cancelled', updated_at=? WHERE id=?").run(ts, id);
    logOperation(db, {
      operationType: 'draft.cancel', objectType: 'voucher_draft', objectId: String(id),
      before: { status: d.status }, after: { status: 'cancelled' }, operator: b.operator || 'web',
    });
    return preview;
  });
}

/** 绑定 PK（POST /api/vouchers/drafts/:id/bind）——纯本地校验 + 写 voucher_bind，等价移植 voucherService.bind */
function bindDraft({ params, body }) {
  const id = posInt(params.id, '草稿 id');
  const b = body || {};
  if (!b.pk) throw err('PARAM_INVALID', '需提供 pk（NCC 凭证 pk_voucher）');
  const pk = String(b.pk);
  const apply = b.apply === true;
  const R = cfgRules();

  return withWriteTx((db) => {
    const draft = db.prepare('SELECT * FROM voucher_draft WHERE id=?').get(id);
    const voucher = db.prepare('SELECT * FROM ncc_voucher WHERE pk_voucher=?').get(pk);
    const bindsOnPk = db.prepare('SELECT * FROM voucher_bind WHERE pk_voucher=? ORDER BY id').all(pk);
    const v = N.voucher.validateBind({ draft, voucher, bindsOnPk }, R);

    const preview = {
      draftId: id, pkVoucher: pk, apply, ok: v.ok, blockers: v.blockers,
      draft: draft ? { no: draft.draft_no, status: draft.status, debit: draft.total_debit_cents } : null,
      voucher: voucher ? { book: voucher.book, period: voucher.period, no: voucher.voucher_no, debit: voucher.debit_cents } : null,
    };
    if (!v.ok || !apply) return preview;

    const ts = now();
    const res = db.prepare(`INSERT INTO voucher_bind (voucher_id,draft_id,pk_voucher,book,period,voucher_no,bound_by,bound_at,verify_json)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      voucher.id, draft.id, pk, voucher.book, voucher.period, voucher.voucher_no, b.operator || 'web', ts,
      JSON.stringify({ method: 'pk_exact', at: ts, draftDebit: draft.total_debit_cents, voucherDebit: voucher.debit_cents }));
    db.prepare("UPDATE voucher_draft SET status='entered', ncc_pk_voucher=?, updated_at=? WHERE id=?").run(pk, ts, draft.id);
    logOperation(db, {
      operationType: 'draft.bind', objectType: 'voucher_draft', objectId: String(id),
      before: { status: draft.status }, after: { status: 'entered', pkVoucher: pk, voucherId: voucher.id },
      operator: b.operator || 'web',
    });
    preview.bindId = Number(res.lastInsertRowid);
    preview.bound = true;
    return preview;
  });
}

module.exports = {
  linkOa, oaGap, unlinkOa, unlinkInvoice, oaExempt, manualClose,
  saveDraft, cancelDraft, bindDraft,
  // 2026-12-11：供回归测试直接调保存校验（与 ncc_apply 的 _internal 同做法）
  _internal: { validateLinesLocal, defaultProjectOf, needsProject, fillProjectAux, invoiceGroupSlot },
};
