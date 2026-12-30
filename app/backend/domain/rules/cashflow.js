'use strict';
/**
 * 现金流分析（3.0，纯函数）——对应 2.1 rules/cashflow.js
 *   只给真正收付了货币资金的凭证挂现金流，分析额合计 = 货币资金发生额；货币资金行本身不挂（F-001 只挂借方）。
 * 口径：config/rules/cashflow.json（R.cashflow）
 */
const { need, needArr, needObj, str, cents, startsAny } = require('./_kit');

const W = 'cashflow.json';
const VERSION = 'cashflow-v3';

function isMoney(code, R) {
  const c = str(code);
  return !!c && startsAny(c, needArr(R, 'cashflow.moneyPrefixes', W));
}

function pickCode(code, R) {
  const c = str(code);
  for (const r of needArr(R, 'cashflow.pickRules', W)) {
    if (startsAny(c, r.prefixes || []) && !startsAny(c, r.excludePrefixes || [])) return r.item;
  }
  return need(R, 'cashflow.defaultItem', W);
}

/** 收入类（收款）项目编码：按 inflowPickRules，缺省取 inflowDefaultItem */
function pickInflowCode(code, R) {
  const c = str(code);
  for (const r of (needObj(R, 'cashflow', W).inflowPickRules || [])) {
    if (startsAny(c, r.prefixes || []) && !startsAny(c, r.excludePrefixes || [])) return r.item;
  }
  return need(R, 'cashflow.inflowDefaultItem', W);
}

function strip(line) {
  let hit = false;
  if (line.cf) { line.cf = null; hit = true; }
  if (line.aux && line.aux.cashFlow) { delete line.aux.cashFlow; hit = true; }
  return hit;
}

/** 收入类现金流项目（收到的现金，如 QAS）：挂贷方对方科目行；其余为支付类，挂借方对方科目行 */
function isInflow(code, R) {
  const it = (R && R.cashflow && R.cashflow.items) ? R.cashflow.items[str(code)] : null;
  return !!(it && it.inflow === true);
}
/** 现金流项目允许挂的方向：收入类挂贷方（收款：货币资金在借方），支付类挂借方（付款：货币资金在贷方） */
function sideAllowed(code, side, R) {
  return isInflow(code, R) ? side === 'credit' : side === 'debit';
}

/**
 * 就地修正一张凭证的现金流分析（2026-12-27 重写）
 *   口径：货币资金行不挂 cf；支付类（QAW/QAX/QAY）挂借方对方科目行，收入类（QAS）挂贷方对方科目行；
 *        现金流净额（贷方挂的收入 − 借方挂的支付）= 货币资金净额（借货币资金 − 贷货币资金）。
 *   行为：① 先清货币资金行与方向不对的 cf；② autoFill!==false 时按净额差额补齐/纠偏：
 *        差额为正 → 在贷方非货币资金行补收入类（QAS）；差额为负 → 在借方非货币资金行补支付类。
 *        保留人工已选的合法编码；逐行顺序填满，部分行写 cfAmountCents（不按比例分摊）。
 *        差额补不齐时 messages 明确报差多少（不静默）。
 */
function apply(lines, opt, R) {
  const list = Array.isArray(lines) ? lines : [];
  const messages = []; const moneyIdx = []; const otherIdx = [];
  list.forEach((l, i) => (isMoney(l.subjectCode, R) ? moneyIdx : otherIdx).push(i));
  const hasMoney = moneyIdx.length > 0;
  const needCf = hasMoney && otherIdx.length > 0;
  const autoFill = !(opt && opt.autoFill === false);
  let cleared = 0; let filled = 0; let adjusted = 0;
  if (!needCf) {
    for (const l of list) if (strip(l)) cleared++;
    messages.push(hasMoney ? '凭证只有货币资金科目之间划转（内部调拨），不产生对外收付，已清空现金流分析'
      : '凭证不涉及货币资金科目（挂账/计提/结转），不需要现金流量分析，已清空');
    return { need: needCf, reason: hasMoney ? 'internal_only' : 'no_money', cleared, filled, adjusted, messages };
  }
  for (const i of moneyIdx) if (strip(list[i])) cleared++;
  // 方向不对的既有分析先清掉（支付类只能挂借方，收入类只能挂贷方），后面按净额重新补
  for (const i of otherIdx) {
    const l = list[i];
    if (l.cf && !sideAllowed(l.cf, l.side, R)) { strip(l); cleared++; }
  }
  const moneyNet = moneyIdx.reduce((s, i) => {
    const l = list[i];
    return s + (l.side === 'debit' ? 1 : -1) * Math.abs(cents(l.amountCents) || 0);
  }, 0);
  const cfNetOf = () => otherIdx.reduce((s, i) => {
    const l = list[i];
    if (!l.cf) return s;
    const a = l.cfAmountCents != null ? Math.abs(cents(l.cfAmountCents) || 0) : Math.abs(cents(l.amountCents) || 0);
    return s + (l.side === 'credit' ? a : -a);
  }, 0);
  if (!autoFill) return { need: needCf, reason: 'paid', cleared, filled: 0, adjusted: 0, messages };

  let gap = moneyNet - cfNetOf();
  if (gap !== 0) {
    const inflow = gap > 0;
    const side = inflow ? 'credit' : 'debit';
    let left = Math.abs(gap);
    const before = left;
    for (const i of otherIdx) {
      if (left <= 0) break;
      const l = list[i];
      if (l.side !== side) continue;
      const rowAmt = Math.abs(cents(l.amountCents) || 0);
      if (!rowAmt) continue;
      if (l.cf && !sideAllowed(l.cf, l.side, R)) continue;
      const cur = l.cf ? Math.min(rowAmt, l.cfAmountCents != null ? Math.abs(cents(l.cfAmountCents) || 0) : rowAmt) : 0;
      const cap = rowAmt - cur;
      if (cap <= 0) continue;
      const take = Math.min(cap, left);
      if (!l.cf) {
        l.cf = inflow ? pickInflowCode(l.subjectCode, R) : pickCode(l.subjectCode, R);
        filled++;
      } else adjusted++;
      const next = cur + take;
      if (next >= rowAmt) delete l.cfAmountCents; else l.cfAmountCents = next;
      left -= take;
    }
    if (left < before) {
      messages.push(`凭证含货币资金科目，已按货币资金净额自动${inflow ? '挂/补齐收入类' : '挂/补齐支付类'}现金流分析 ${filled + adjusted} 行（合计＝货币资金净额）`);
    }
    if (left > 0) {
      messages.push(`货币资金净额与对方科目金额还差 ${(left / 100).toFixed(2)} 元，无法全部分摊现金流分析，请核对分录`);
    }
  }
  return { need: needCf, reason: 'paid', cleared, filled, adjusted, messages };
}

/** 只判断不改 */
function audit(lines, R) {
  const list = Array.isArray(lines) ? lines : [];
  const hasMoney = list.some(l => isMoney(l.subjectCode, R));
  const others = list.some(l => !isMoney(l.subjectCode, R));
  const withCf = list.filter(l => l.cf);
  const creditCf = withCf.filter(l => l.side === 'credit');
  return { hasMoney, need: hasMoney && others, cfLines: withCf.length, wrong: !(hasMoney && others) && withCf.length > 0,
    creditCf: creditCf.length, codes: [...new Set(withCf.map(l => l.cf))] };
}

/** 现金流项目是否已实抓核对（F-234：verified=false 写入后须提示回看卡片） */
function unverified(code, R) {
  const it = needObj(R, 'cashflow.items', W)[code];
  if (!it) return true;
  return it.verified !== true;
}

module.exports = { VERSION, apply, audit, pickCode, pickInflowCode, isMoney, isInflow, sideAllowed, unverified };
