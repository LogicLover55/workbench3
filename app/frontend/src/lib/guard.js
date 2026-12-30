// 纯函数：并行期写权与凭证借贷平衡（容差 0）

/**
 * 写权状态：默认只读（取不到配置也只读，宁严勿松）
 * @param {object|null} L       /api/meta/labels 的 data
 * @param {object|null} health  /api/health
 */
export function writeState(L, health) {
  const uiRO = !(L && L.ui && L.ui.readOnly === false);
  const ew = health && health.externalWrite;
  const hRO = !(ew && ew.enabled === true);
  return {
    readOnly: uiRO || hRO,
    hint: (L && L.ui && L.ui.readOnlyHint) || '',
    owner: (L && L.ui && L.ui.writeOwner) || (ew && ew.owner) || '',
  };
}

/** 是否允许真正发写请求：只读期一律不发 */
export function shouldSendWrite(state) {
  return !!state && state.readOnly === false;
}

const num = v => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
};
const first = (o, keys) => {
  for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return null;
};

/** 凭证分录统一成 {summary, subject, aux, debit, credit}（整数分） */
export function normalizeLines(lines) {
  return (Array.isArray(lines) ? lines : []).map((l, i) => ({
    no: first(l, ['seq', 'lineNo', 'line_no', 'detailindex']) || i + 1,
    summary: first(l, ['summary', 'explanation', 'memo']) || '',
    subject: first(l, ['subjectLabel', 'subjectFull', 'subject', 'subjectName', 'subject_name', 'subject_path', 'subjectCode', 'subject_code']) || '',
    aux: first(l, ['auxText', 'aux_text']) || (Array.isArray(l && l.aux) ? l.aux.join('；') : ''),
    debit: num(first(l, ['debitCents', 'debit_cents', 'localDebitCents', 'local_debit_cents', 'drCents', 'dr_cents'])),
    credit: num(first(l, ['creditCents', 'credit_cents', 'localCreditCents', 'local_credit_cents', 'crCents', 'cr_cents'])),
  }));
}

/** 借贷合计与差额；|差额| > 容差（裁决为 0）即阻断 */
export function balanceOf(lines, toleranceCents = 0) {
  const ls = normalizeLines(lines);
  const debit = ls.reduce((s, l) => s + l.debit, 0);
  const credit = ls.reduce((s, l) => s + l.credit, 0);
  const diff = debit - credit;
  const tol = Number.isInteger(toleranceCents) && toleranceCents >= 0 ? toleranceCents : 0;
  return { debit, credit, diff, blocked: ls.length === 0 ? false : Math.abs(diff) > tol, empty: ls.length === 0 };
}
