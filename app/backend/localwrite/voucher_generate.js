'use strict';
/**
 * 生成凭证草稿：POST /api/vouchers/drafts/generate（routes.js 登记为 target:'wb'，由 dispatch 的
 * localwrite 分支接管）
 *
 * 为什么现在能做了：3.0 原生规则引擎在 app/queries/services/voucherDraftService.js
 * + domain/rules/voucherRender.js（模板匹配/变体/现金流/辅助核算补齐）。
 * 只读支持层 support/db.js 把 tx/run 封死，但 generate() 本身是只读推演：
 *   generate() 是纯只读推演（不写库、不连外部），在 3.0 只读运行时里跑得通，
 *   连现金流自动挂载、班组/人员辅助补齐、开票一次出两张（开票 + 税金）都对。
 * 真正缺的只是"把结果写进 voucher_draft"这一步——本模块补的就是这一步。
 *
 * 刻意不做的两件事：
 *   1) 不放开 support/db.js 的写闸门。只读运行时"只接受只读连接"的断言是 3.0 的安全底座，
 *      为了一个写接口把它撬开，等于把整套读接口的隔离一起拆掉。写入走 localwrite/_core 的
 *      独立可写连接（与本目录其它 30 多个本地写接口同一范式）。
 *   2) 不复制 draftRepo.insertFull。字段照抄（列名逐个对齐 2.1），但用本地 SQL 写，
 *      这样 2.1 的仓库层永远是只读的。
 *
 * 与 2.1 的语义一致：
 *   - body.apply !== true → 只推演，不落库（返回每张草稿的行、金额、警告）
 *   - 同一单据已有未结束草稿 → 拒绝（generate() 自带的 draft_duplicate blocker，本模块原样透出）
 *   - 缺抵扣额的票：apply 时先经网关让易税算一次（2.1 是 deductionAutoService，这里是
 *     p7/auto_deduction.js 的等价物）；autoDeduction:false 可显式关掉
 *   - 落库与审计同事务；草稿号按期间连续取，两张一组（开票 + 税金）不会撞号
 *
 * 与 2.1 的唯一差异：失败时返回结构化 blockers（code/message），2.1 是纯字符串数组。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');

let _svc = null;
/** legacy 桥接是懒加载的（首次调用才 require 1475 行规则引擎），避免拖慢服务启动 */
function svc() { return _svc || (_svc = require('../app/queries/services/voucherDraftService')); }

let _cfgMod = null;
function bookAbbr(book) {
  if (!_cfgMod) _cfgMod = require('../app/queries/support/config');
  return _cfgMod.bookAbbr(book) || String(book || '').toUpperCase();
}

/** 草稿号：DR-<账簿缩写>-<YYYYMM>-<3 位序号>，逐字对齐 2.1 draftRepo.nextDraftNo */
function nextDraftNo(db, book, period) {
  const prefix = `DR-${bookAbbr(book)}-${String(period || '').replace('-', '')}`;
  const row = db.prepare('SELECT draft_no FROM voucher_draft WHERE draft_no LIKE ? ORDER BY draft_no DESC LIMIT 1').get(`${prefix}-%`);
  const seq = row ? Number(String(row.draft_no).split('-').pop()) + 1 : 1;
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}

/** 落库：列与 2.1 draftRepo.insertFull 逐个对齐（多写的 oa_ids/meta_json 是该表已有列） */
function insertDraft(db, d, draftNo, validation) {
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
    validation ? JSON.stringify(validation) : null,
    null, null, null, ts, ts,
  );
  return Number(res.lastInsertRowid);
}

/** 草稿摘要（推演/落地都返回它，前端不必分辨来源） */
function brief(d, draftNo, validation) {
  return {
    draftNo: draftNo || d.draftNo || null,
    book: d.book, period: d.period, voucherDate: d.voucherDate,
    sourceType: d.sourceType, oaId: d.oaId || null, oaIds: d.oaIds || [],
    summary: d.summary, attachment: d.attachment == null ? null : Number(d.attachment),
    debitCents: d.totalDebitCents || 0, creditCents: d.totalCreditCents || 0,
    lines: (d.lines || []).map(l => ({
      no: l.no, side: l.side, subjectCode: l.subjectCode, subjectName: l.subjectName,
      summary: l.summary, amountCents: l.amountCents, aux: l.aux || null, cf: l.cf || null,
    })),
    warnings: (d.meta && d.meta.warnings) || [],
    validation: validation || null,
  };
}

async function generateDrafts({ body }) {
  const b = body || {};
  const oaIds = Array.isArray(b.oaIds) ? b.oaIds.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
  if (!oaIds.length) throw err('PARAM_INVALID', '需提供 oaIds（数组，单据 id）');
  if (oaIds.length > 200) throw err('PARAM_INVALID', '一次最多 200 张单');
  if (b.offsets != null && (typeof b.offsets !== 'object' || Array.isArray(b.offsets))) throw err('PARAM_INVALID', 'offsets 必须是 {单据id: 调整分} 对象');

  const apply = b.apply === true;
  const opts = { oaIds, offsets: b.offsets || null, operator: b.operator || 'web' };
  if (b.subjectChoice) opts.subjectChoice = String(b.subjectChoice);
  if (b.receiptOrgFeeRate != null && b.receiptOrgFeeRate !== '') opts.receiptOrgFeeRate = b.receiptOrgFeeRate;

  // 1) 缺抵扣额的票先让易税算一次：与 2.1 一致，只在真正要落库时写；autoDeduction:false 可关
  let autoDeduction = null;
  if (apply && b.autoDeduction !== false) {
    autoDeduction = await require('../p7/auto_deduction').ensureForDocs(oaIds);
  }

  // 2) 只读推演（规则引擎全在 legacy 服务里，不写库）
  const g = svc().generate(opts);
  if (!g.ok) {
    const blockers = (g.blockers || []).map(x => (typeof x === 'string' ? { code: 'draft_blocked', message: x } : x));
    const msg = blockers.length ? blockers.map(x => x.message).join('；') : '生成被规则阻断';
    // 2026-12-14：分包「未归类」时 generate 返回 needChoice（合同履约成本 4 个末级科目），
    //   原样塞进 error 交给 dispatch → 前端弹选择框，用户选完带 subjectChoice 重发。
    //   以前这里只透出 blockers，选择框永远弹不出来，用户只看到「请先选择成本科目」的死胡同。
    throw err('DRAFT_INVALID', msg, { blockers, existing: g.existing || null, needChoice: g.needChoice || null });
  }
  const list = (g.drafts && g.drafts.length) ? g.drafts : [g.draft];

  // 3) 不落库：原样返回推演结果（含每行科目/辅助/现金流）
  if (!apply) {
    const out = {
      apply: false,
      count: list.length,
      drafts: list.map((d, i) => brief(d, d.draftNo || (i === 0 ? d.draftNo : null), null)),
      warnings: g.warnings || [],
      scopeNote: '未落库：本次只推演。确认无误后带 apply:true 再调一次才写 voucher_draft。',
    };
    if (autoDeduction) out.autoDeduction = autoDeduction;
    return out;
  }

  // 4) 落库：先算校验（只读连接），再在单事务内取号 + 插入 + 审计
  const prepared = list.map(d => ({
    d,
    validation: svc().validateLines({ book: d.book, lines: d.lines, docs: (d.meta && d.meta.docs) || [], draftId: null }),
  }));

  const saved = withWriteTx((db) => prepared.map(({ d, validation }) => {
    // 每张落库前重新取号：同一期间连出两张（开票 + 税金）必须拿到相邻号
    const draftNo = nextDraftNo(db, d.book, d.period);
    const id = insertDraft(db, d, draftNo, validation);
    logOperation(db, {
      operationType: 'draft.generate', objectType: 'voucher_draft', objectId: String(id),
      after: { draftNo, oaIds: d.oaIds, debit: d.totalDebitCents, group: (d.meta && d.meta.group) || null, warnings: (g.warnings || []).length },
      operator: opts.operator,
    });
    return { id, draftNo, validation };
  }));

  const drafts = saved.map((s, i) => ({
    ...brief(prepared[i].d, s.draftNo, s.validation),
    id: s.id,
    draft: svc().draftView(s.id),
  }));

  const out = {
    apply: true,
    count: drafts.length,
    id: drafts[0].id,
    draftNo: drafts[0].draftNo,
    ids: drafts.map(x => x.id),
    draftNos: drafts.map(x => x.draftNo),
    // 2026-12-23 一票多单（共票组）：后端自动并入了同票组其他单据 → 回传实际生成的单据 id 列表
    oaIds: (g.oaIds && g.oaIds.length) ? g.oaIds : oaIds,
    validation: drafts[0].validation,
    drafts,
    warnings: g.warnings || [],
  };
  if (autoDeduction) out.autoDeduction = autoDeduction;

  // 2026-12-08 用户反馈第 1 条：生成完草稿，页面上的「生成凭证草稿」按钮还在。
  //   根因不是前端没刷新 —— 是 oa_document.processing_status 还停在 waiting_voucher（状态是落库字段，
  //   只有同步/重算时才写）。这里落库后立刻按本次单据重算一次，状态才会走到 waiting_ncc_entry，
  //   按钮才会消失、换成「打开草稿」。重算失败不影响草稿本身（草稿已提交），只把结果带回前端。
  try {
    const st = require('./sync').recalc({ docIds: (g.oaIds && g.oaIds.length) ? g.oaIds : oaIds, apply: true });
    out.recalc = { changed: st.changed || 0, byStatus: st.byStatus || {}, transitions: st.transitions || [] };
  } catch (e) {
    out.recalc = { error: e && e.message ? e.message : String(e) };
  }
  return out;
}

module.exports = { generateDrafts, nextDraftNo };
