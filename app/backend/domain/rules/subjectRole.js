'use strict';
/**
 * 科目性质判定（3.0，纯函数）——对应 2.1 rules/subjectRole.js
 * 口径全部来自 config/rules/subject-role.json（R.subjectRole）。
 */
const { need, needArr, needObj, re, str, startsAny } = require('./_kit');

const VERSION = 'subject-role-v3';
const W = 'subject-role.json';

function sepOf(R) { return re(need(R, 'subjectRole.pathSeparatorPattern', W)); }

/** 科目码 → 角色（subject_path 为空时使用） */
function roleOfCode(code, R) {
  const c = str(code);
  const fb = need(R, 'subjectRole.fallbackRole', W);
  if (!c) return fb;
  for (const rule of needArr(R, 'subjectRole.codeRules', W)) {
    if (startsAny(c, rule.prefixes || [])) return rule.role;
  }
  return fb;
}

/** 单行科目角色：先看路径一级名，再看科目码 */
function roleOf(line, R) {
  const map = needObj(R, 'subjectRole.pathRole', W);
  const p = str(line && (line.subject_path || line.subjectPath));
  const head = p.split(sepOf(R))[0].trim();
  if (head && map[head]) return map[head];
  return roleOfCode(line && (line.subject_code || line.subjectCode), R);
}

/** 整张凭证角色（借方科目决定是否“该有发票”） */
function voucherRole(lines, R) {
  const list = Array.isArray(lines) ? lines : [];
  const costRole = need(R, 'subjectRole.costRole', W);
  const fundRole = need(R, 'subjectRole.fundRole', W);
  const fb = need(R, 'subjectRole.fallbackRole', W);
  const debitRoles = {};
  const costSubjects = [];
  for (const l of list) {
    const debit = Number(l.debit_cents || l.debitCents || 0);
    if (!debit) continue;                       // 负数借方（冲销）同样按科目属性计入
    const r = roleOf(l, R);
    debitRoles[r] = (debitRoles[r] || 0) + Math.abs(debit);
    if (r === costRole) {
      const name = str(l.subject_path || l.subjectPath || l.subject_name || l.subjectName)
        .split(sepOf(R)).filter(Boolean).slice(-1)[0] || '';
      if (name && !costSubjects.includes(name)) costSubjects.push(name);
    }
  }
  let creditRole = fb;
  for (const l of list) {
    const credit = Number(l.credit_cents || l.creditCents || 0);
    if (credit <= 0) continue;
    const r = roleOf(l, R);
    if (r === fundRole) { creditRole = fundRole; break; }
    if (creditRole === fb) creditRole = r;
  }
  let role = need(R, 'subjectRole.defaultVoucherRole', W);
  for (const [lineRole, vRole] of needArr(R, 'subjectRole.voucherRoleOrder', W)) {
    if (debitRoles[lineRole]) { role = vRole; break; }
  }
  let expected = needObj(R, 'subjectRole.expected', W)[role] || [];
  // 2026-12-17：贷方是资金往来（fund）的入账类凭证 = 内部资金转账/费用分摊（如 借 合同履约成本 贷 内部往来\内行存款），
  //   对应单据可能是「内部资金转账」等资金类流程，不能只看借方限定单据类型 → 取消 expected 限制
  const relax = R.subjectRole && R.subjectRole.creditSideRelax;
  const relaxCreditSide = !!(relax && role === relax.debitRole
    && Array.isArray(relax.creditRoles) && relax.creditRoles.includes(creditRole));
  if (relaxCreditSide) expected = [];
  const needInv = needArr(R, 'subjectRole.needInvoiceRoles', W).some(k => !!debitRoles[k]);
  return { role, needInvoice: needInv, expected: [...expected], debitRoles, costSubjects, creditRole, version: VERSION };
}

/** 列表页拼接串还原（`code|path,...` 或旧格式 `path,...`）*/
function roleOfPaths(concat, codeFallback, R) {
  const items = str(concat).split(',').map(s => s.trim()).filter(Boolean);
  if (!items.length) return voucherRole([{ subject_code: codeFallback, debit_cents: 1 }], R);
  return voucherRole(items.map(it => {
    const bar = it.indexOf('|');
    if (bar < 0) return { subject_path: it, debit_cents: 1 };
    return { subject_code: it.slice(0, bar).trim(), subject_path: it.slice(bar + 1).trim(), debit_cents: 1 };
  }), R);
}

/** 科目中文名：去掉末级“计量词” */
function subjectLabel(path, name, R) {
  const tail = needArr(R, 'subjectRole.measureTail', W);
  const segs = str(path).split(sepOf(R)).map(s => s.trim()).filter(Boolean);
  if (!segs.length) {
    const n = str(name);
    return tail.includes(n) ? '' : n;
  }
  while (segs.length > 1 && tail.includes(segs[segs.length - 1])) segs.pop();
  return segs.join(need(R, 'subjectRole.labelJoiner', W));
}

module.exports = { VERSION, roleOf, roleOfCode, voucherRole, roleOfPaths, subjectLabel };
