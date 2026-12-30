'use strict';
/**
 * 凭证草稿人工切换（3.0，纯函数，禁 IO）——口径：config/rules/voucher-switch.json（R.voucherSwitch）
 *
 * 2026-12-27 用户裁决：
 *   - 转账通知单「增加/减少项目可用资金」工作台不自动判断，给双向切换按钮（人工判断）；
 *   - 材料采购「结算单样式 ↔ 冲借款样式」不按摘要猜，给双向切换按钮；
 *   - 借款单收款方是公司→挂公司付款额（贷方默认内行存款），示例客户G继续挂职工借款；
 *     编辑器给「内行存款 ↔ 外埠存款」切换按钮；
 *   - 借款实际由甲方代付（表单不体现）→ 人工切「甲方代付」（贷 11220307 应收账款-代付款），可取消恢复。
 *
 * 约定：切换只改分录（科目/辅助/摘要/方向/现金流），不改金额；现金流一律清空后由保存时
 *   cashflow.apply 按货币资金净额重挂（transfer 切换后方向反转，必须重挂）。
 *   返回 { ok, lines, summary?, messages, blockers }；summary 有值时调用方应同步更新表头摘要。
 */
const K = require('./_kit');
const { need, needObj, re, str, fmt } = K;
const W = 'voucher-switch.json';

function VS(R) { return needObj(R, 'voucherSwitch', W); }
function clone(l) { return { ...l, aux: { ...(l.aux || {}) } }; }
function trim(s) { return str(s).trim(); }
function pickFirstLine(lines) { return lines && lines.length ? lines[0] : null; }

function isMaterial(ctx, vs) {
  const t = ctx.templateSnapshot || {};
  if (t.template) return t.template === 'material_purchase';
  const credits = (ctx.lines || []).filter(l => l.side === 'credit');
  return credits.length > 0 && credits.every(l => {
    const c = str(l.subjectCode);
    return c === str(vs.material.settleCredit.code) || c === str(vs.material.borrowCredit.code);
  });
}

/** 当前草稿可用的切换按钮（按草稿现状给出方向，前端直接渲染） */
function available(ctx, R) {
  const vs = VS(R);
  const meta = ctx.meta || {};
  const mode = meta.mode;
  const lines = ctx.lines || [];
  const out = [];
  if (mode === 'transfer_oa') {
    const mi = lines.findIndex(l => str(l.subjectCode) === str(vs.transfer.moneySubject));
    if (mi >= 0) {
      if (lines[mi].side === 'credit') out.push({ kind: 'transfer.increase', label: vs.transfer.toIncreaseLabel });
      else out.push({ kind: 'transfer.decrease', label: vs.transfer.toDecreaseLabel });
    }
    return out;
  }
  if (mode === 'settle' && isMaterial(ctx, vs)) {
    const credits = lines.filter(l => l.side === 'credit');
    const hasBorrow = credits.some(l => str(l.subjectCode) === str(vs.material.borrowCredit.code));
    const hasSettle = credits.some(l => str(l.subjectCode) === str(vs.material.settleCredit.code));
    if (hasBorrow) out.push({ kind: 'material.settle', label: vs.material.toSettleLabel });
    if (hasSettle) out.push({ kind: 'material.borrow', label: vs.material.toBorrowLabel });
    return out;
  }
  if (mode === 'loan') {
    const credit = lines.find(l => l.side === 'credit');
    const debit = lines.find(l => l.side === 'debit');
    if (!credit || !debit) return out;
    const L = needObj(R, 'loan', 'loan.json');
    const op = vs.loan.ownerPay;
    const cCode = str(credit.subjectCode);
    const dCode = str(debit.subjectCode);
    if (cCode === str(op.credit.code)) {
      out.push({ kind: 'loan.normal', label: op.toNormalLabel });
      return out;
    }
    const fixedDebit = [
      L.creditOver && L.creditOver.code, L.creditUnder && L.creditUnder.code,
      L.agreement && L.agreement.credit && L.agreement.credit.code,
    ].filter(Boolean).map(String);
    const normalLoan = !fixedDebit.includes(dCode)
      && (cCode === str(vs.loan.creditOver.code) || cCode === str(vs.loan.creditUnder.code));
    if (!normalLoan) return out;
    if (cCode === str(vs.loan.creditUnder.code)) out.push({ kind: 'loan.over', label: vs.loan.toOverLabel });
    if (cCode === str(vs.loan.creditOver.code)) out.push({ kind: 'loan.under', label: vs.loan.toUnderLabel });
    if (debit.aux && trim(debit.aux.counterparty)) {
      const bk = (op.byBook || {})[ctx.book];
      out.push({ kind: 'loan.ownerPay', label: op.toOwnerPayLabel, needInput: !(bk && bk.counterparty && bk.suffix) });
    }
    return out;
  }
  return out;
}

/* ------------------------------ 各切换实现 ------------------------------ */

function switchTransfer(lines, kind, vs) {
  const T = vs.transfer;
  const mi = lines.findIndex(l => str(l.subjectCode) === str(T.moneySubject));
  if (mi < 0) return { blockers: [{ code: 'switch_not_applicable', message: `分录里没有货币资金科目 ${T.moneySubject}，不能切换增减资金` }] };
  const wantSide = kind === 'transfer.increase' ? 'debit' : 'credit';
  if (lines[mi].side === wantSide) {
    return { blockers: [{ code: 'switch_already', message: `当前已是${kind === 'transfer.increase' ? '增加' : '减少'}项目可用资金方向，无需重复切换` }] };
  }
  const out = lines.map(l => {
    const c = clone(l);
    c.side = c.side === 'debit' ? 'credit' : 'debit';
    c.cf = null; c.cfAmountCents = null;
    return c;
  });
  return { lines: out, messages: [kind === 'transfer.increase' ? T.increaseNote : T.decreaseNote] };
}

function switchMaterial(ctx, lines, kind, opts, vs) {
  const M = vs.material;
  if (!isMaterial(ctx, vs)) return { blockers: [{ code: 'switch_not_applicable', message: '只有材料采购结算草稿支持结算单/冲借款样式切换' }] };
  const out = lines.map(clone);
  const credits = out.filter(l => l.side === 'credit');
  if (!credits.length) return { blockers: [{ code: 'switch_not_applicable', message: '分录没有贷方行，不能切换材料样式' }] };
  const toSettle = kind === 'material.settle';
  const targetCode = toSettle ? M.settleCredit.code : M.borrowCredit.code;
  const doc0 = (ctx.meta && ctx.meta.docs && ctx.meta.docs[0]) || {};
  const applicant = trim(opts.applicant || doc0.applicant) || trim(credits[0].aux && credits[0].aux.person) || '';
  const auxCpLine = out.find(l => l.aux && trim(l.aux.counterparty));
  let counterparty = auxCpLine ? trim(auxCpLine.aux.counterparty) : '';
  if (!counterparty && opts.counterparty) counterparty = trim(opts.counterparty);
  if (!counterparty) {
    const m = trim(credits[0].summary).match(/^付(.+?)材料款/);
    if (m) counterparty = m[1];
  }
  if (toSettle && !counterparty) {
    return { blockers: [{ code: 'counterparty_missing', message: '取不到收款单位（发票销方/客商辅助/摘要），不能切结算单样式；请先在贷方行客商列填上收款单位再保存重试' }] };
  }
  if (!toSettle && !applicant) {
    return { blockers: [{ code: 'applicant_missing', message: '取不到材料采购经办人（申请人），不能切冲借款样式' }] };
  }
  const stripRe = re(M.stripBorrowPattern);
  for (const l of out) {
    if (l.side === 'credit') {
      if (toSettle) {
        l.subjectCode = str(M.settleCredit.code);
        l.subjectName = str(M.settleCredit.name);
        delete l.aux.person;
        l.aux.counterparty = counterparty;
        l.kind = 'payable';
      } else {
        l.subjectCode = str(M.borrowCredit.code);
        l.subjectName = str(M.borrowCredit.name);
        delete l.aux.counterparty;
        l.aux.person = applicant;
        l.kind = 'borrow';
      }
    }
    let s = trim(l.summary);
    if (toSettle) {
      if (s) s = s.replace(stripRe, '').trim();
    } else if (s) {
      const suf = fmt(M.borrowSuffix, { applicant });
      if (!stripRe.test(s)) s = s + suf;
    }
    if (s) l.summary = s;
    l.cf = null; l.cfAmountCents = null;
  }
  const first = pickFirstLine(out);
  return {
    lines: out,
    summary: first ? first.summary : undefined,
    messages: [toSettle ? '已切换为结算单样式：贷方改为应付账款-材料款-结算额（客商=收款单位），摘要已去掉「冲XX借款」，现金流已清空' : '已切换为冲借款样式：贷方改为其他应收款-职工借款（人员=经办人），摘要已加「冲XX借款」，现金流已清空'],
  };
}

function switchLoan(ctx, lines, kind, opts, vs, R) {
  const L = needObj(R, 'loan', 'loan.json');
  const VS = vs.loan;
  const out = lines.map(clone);
  const credit = out.find(l => l.side === 'credit');
  const debit = out.find(l => l.side === 'debit');
  if (!credit || !debit) return { blockers: [{ code: 'switch_not_applicable', message: '分录缺借方或贷方行，不能切换借款口径' }] };
  const OP = VS.ownerPay;

  if (kind === 'loan.over' || kind === 'loan.under') {
    const target = kind === 'loan.over' ? VS.creditOver : VS.creditUnder;
    if (str(credit.subjectCode) === str(target.code)) {
      return { blockers: [{ code: 'switch_already', message: `贷方已是 ${target.code}，无需重复切换` }] };
    }
    if (![str(VS.creditOver.code), str(VS.creditUnder.code)].includes(str(credit.subjectCode))) {
      return { blockers: [{ code: 'switch_not_applicable', message: `贷方科目 ${credit.subjectCode} 不是内行/外埠存款，不能切换` }] };
    }
    credit.subjectCode = str(target.code);
    credit.subjectName = str(target.name);
    credit.kind = 'fund';
    if (target.companyAux) {
      if (!trim(credit.aux.counterparty)) {
        credit.aux.counterparty = need(R, 'voucherRender.internalCounterparty', 'voucher-render.json');
      }
    } else {
      delete credit.aux.counterparty;
    }
    credit.cf = null; credit.cfAmountCents = null;
    return { lines: out, messages: [`已切换贷方为 ${str(target.code)} ${str(target.name)}`] };
  }

  if (kind === 'loan.ownerPay') {
    if (str(credit.subjectCode) === str(OP.credit.code)) {
      return { blockers: [{ code: 'switch_already', message: '贷方已是应收账款-代付款，无需重复切换' }] };
    }
    const bk = (OP.byBook || {})[ctx.book] || {};
    const party = trim(opts.counterparty || bk.counterparty);
    const suffix = trim(opts.suffix || bk.suffix);
    if (!party || !suffix) {
      return { blockers: [{ code: 'owner_pay_input_required', message: str(OP.needInputNote), needInput: { counterparty: !party, suffix: !suffix } }] };
    }
    const target = trim(debit.aux && debit.aux.counterparty) || trim(debit.aux && debit.aux.person)
      || trim((ctx.meta && ctx.meta.docs && ctx.meta.docs[0] && ctx.meta.docs[0].applicant));
    if (!target) return { blockers: [{ code: 'counterparty_missing', message: '借方取不到收款单位/收款人，不能生成代付摘要' }] };
    const oldSum = trim(debit.summary || credit.summary);
    let purpose = oldSum;
    if (purpose.startsWith(`付${target}`)) purpose = purpose.slice(1 + target.length);
    else if (purpose.startsWith('付')) purpose = purpose.slice(1);
    purpose = purpose.replace(re(OP.purposeStripPattern), '').trim();
    if (!purpose) return { blockers: [{ code: 'purpose_missing', message: `从摘要「${oldSum}」里拆不出用途（去掉收款人与末尾「借款」后为空），请手工改摘要后再切代付` }] };
    const sum = fmt(OP.summary, { counterparty: target, purpose, suffix });
    const project = trim(opts.project || (credit.aux && credit.aux.project) || (debit.aux && debit.aux.project) || ctx.defaultProject);
    credit.subjectCode = str(OP.credit.code);
    credit.subjectName = str(OP.credit.name);
    credit.aux = { counterparty: party };
    if (project) credit.aux.project = project;
    credit.kind = 'fund';
    for (const l of out) {
      l.summary = sum;
      l.cf = null; l.cfAmountCents = null;
    }
    return {
      lines: out,
      summary: sum,
      messages: [`已切换为甲方代付：贷方 ${str(OP.credit.code)} ${str(OP.credit.name)}（客商=${party}，项目=${project || '未填'}），摘要「${sum}」`],
    };
  }

  if (kind === 'loan.normal') {
    if (str(credit.subjectCode) !== str(OP.credit.code)) {
      return { blockers: [{ code: 'switch_not_applicable', message: `贷方科目 ${credit.subjectCode} 不是应收账款-代付款，没有可取消的甲方代付` }] };
    }
    const target = VS.creditOver;
    const oldSum = trim(debit.summary || credit.summary);
    let base = oldSum.replace(/-[^-]*$/, '').trim();
    if (!base) base = oldSum;
    if (!base.endsWith(str(OP.restoreSuffix))) base += str(OP.restoreSuffix);
    credit.subjectCode = str(target.code);
    credit.subjectName = str(target.name);
    delete credit.aux.counterparty;
    if (target.companyAux) {
      credit.aux.counterparty = need(R, 'voucherRender.internalCounterparty', 'voucher-render.json');
    }
    credit.kind = 'fund';
    for (const l of out) {
      l.summary = base;
      l.cf = null; l.cfAmountCents = null;
    }
    return {
      lines: out,
      summary: base,
      messages: [`已取消甲方代付：贷方恢复 ${str(target.code)} ${str(target.name)}，摘要恢复「${base}」`],
    };
  }
  return { blockers: [{ code: 'switch_unknown', message: `未知切换类型 ${kind}` }] };
}

/**
 * 执行切换（纯函数）。
 * ctx: { lines, meta, templateSnapshot, book, summary, defaultProject }
 * opts: { applicant, counterparty, suffix, project }（前端/调用方补充的输入，缺省用草稿与账簿预配）
 */
function apply(ctx, kind, opts, R) {
  const vs = VS(R);
  const o = opts || {};
  const lines = (ctx.lines || []).map(clone);
  const k = str(kind);
  let r;
  if (k === 'transfer.increase' || k === 'transfer.decrease') r = switchTransfer(lines, k, vs);
  else if (k === 'material.settle' || k === 'material.borrow') r = switchMaterial(ctx, lines, k, o, vs);
  else if (k === 'loan.over' || k === 'loan.under' || k === 'loan.ownerPay' || k === 'loan.normal') r = switchLoan(ctx, lines, k, o, vs, R);
  else return { ok: false, lines, messages: [], blockers: [{ code: 'switch_unknown', message: `未知切换类型 ${kind}` }] };
  if (r.blockers && r.blockers.length) return { ok: false, lines, messages: [], blockers: r.blockers };
  return { ok: true, lines: r.lines || lines, summary: r.summary, messages: r.messages || [], blockers: [] };
}

module.exports = { available, apply, isMaterial };
