'use strict';
/**
 * 结转凭证识别（3.0，纯函数）——对应 2.1 rules/closingVoucher.js
 * 口径：config/rules/closing-voucher.json（R.closingVoucher）
 */
const { need, needArr, needObj, re, str, startsAny } = require('./_kit');

const VERSION = 'closing-voucher-v3';
const W = 'closing-voucher.json';

function headOf(line, R) {
  const p = str(line && (line.subject_path || line.subjectPath));
  const head = p.split(re(need(R, 'closingVoucher.pathSeparatorPattern', W))).map(s => s.trim()).filter(Boolean)[0];
  if (head) return head;
  const code = str(line && (line.subject_code || line.subjectCode));
  for (const [prefix, name] of needArr(R, 'closingVoucher.codeHead', W)) if (startsAny(code, [prefix])) return name;
  return '';
}

const uniq = arr => [...new Set(arr.filter(Boolean))];
const allIn = (arr, set) => arr.length > 0 && arr.every(x => set.includes(x));

function classify(lines, R) {
  const C = needObj(R, 'closingVoucher', W);
  const sets = needObj(C, 'sets', W);
  const debits = []; const credits = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    const dir = str(l && (l.direction || l.side));
    const head = headOf(l, R);
    if (!head) continue;
    if (C.creditDirections.includes(dir)) credits.push(head); else debits.push(head);
  }
  const D = uniq(debits); const Cr = uniq(credits);
  const out = { closing: false, kind: null, label: null, version: VERSION, debits: D, credits: Cr };
  if (!D.length || !Cr.length) return out;
  for (const k of needArr(C, 'kinds', W)) {
    if (allIn(D, need(sets, k.debit, W)) && allIn(Cr, need(sets, k.credit, W))) return { ...out, closing: true, kind: k.key, label: k.label };
  }
  return out;
}

function classifyConcat(concat, R) {
  const s = needObj(R, 'closingVoucher.concat', W);
  const items = str(concat).split(s.itemSeparator).map(x => x.trim()).filter(Boolean);
  return classify(items.map(it => {
    const p = it.split(s.fieldSeparator);
    return { direction: p[0] || '', subject_code: p[1] || '', subject_path: p[2] || '' };
  }), R);
}

function note(c, R) {
  if (!c || !c.closing) return null;
  const k = needArr(R, 'closingVoucher.kinds', W).find(x => x.key === c.kind);
  return k ? k.note : null;
}

module.exports = { VERSION, classify, classifyConcat, note, headOf };
