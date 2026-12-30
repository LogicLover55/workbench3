'use strict';
/**
 * 项目归属判定（纯函数）—— 口径：config/rules/project-resolve.json（R.projectResolve）
 * 供 localwrite/syncDaily（写入归一化）与 app/queries/support/oaNorm（读模型）共用，
 * 两处此前各自硬编码了同一组正则与字段清单（2026-12-23 收口）。
 */
const { need, needArr, needObj, needStr, needInt, re, str } = require('./_kit');

const RULE_VERSION = 'project-resolve-v1';
const W = 'project-resolve.json';

function titleCfg(R) {
  return needObj(needObj(R, 'projectResolve', W), 'title', W);
}

/** 表单里可能写着项目名的字段（按可信度排序）：[项目名称, ...org] */
function fields(R) {
  const c = needObj(R, 'projectResolve', W);
  const pn = needStr(c, 'fields.projectName', W);
  const org = needArr(c, 'fields.org', W);
  return [pn, ...org];
}

/**
 * 从一段文字里抽出「具体项目名」。不是项目（公司名、机关、部门、单据名）时返回 null。
 */
function extractProjectName(s, R) {
  const T = titleCfg(R);
  let t = str(s);
  if (!t) return null;
  if (re(needStr(T, 'excludePattern', W)).test(t)) return null;
  const m = t.match(/^【[^】]*】\s*(.+)$/);          // 「【示例建工】xxx」→「xxx」
  if (m) t = m[1].trim();
  t = t.replace(/【易税】/g, '').trim();
  if (!t) return null;
  if (re(needStr(T, 'docNamePattern', W)).test(t)) return null;
  if (re(needStr(T, 'companyPattern', W)).test(t)) return null;
  const core = t.replace(re(needStr(T, 'noiseOrgPattern', W), 'g'), '').replace(re(needStr(T, 'stripCharsPattern', W), 'g'), '');
  if (!core || re(needStr(T, 'genericOnlyPattern', W)).test(core)) return null;
  if (!re(needStr(T, 'projectPattern', W), String(T.projectFlags || '')).test(core)) return null;
  return t;
}

/** 从标题里抽项目名：按「-」分段逐段试，超长段（整条标题/说明文字）跳过 */
function projectNameFromTitle(title, R) {
  const T = titleCfg(R);
  const max = needInt(T, 'maxSegmentLength', W);
  const t = str(title);
  const segs = t.split(/[-—]/).map(s => s.trim()).filter(Boolean);
  const list = segs.length > 1 ? segs : [t];
  for (const s of list) {
    if (s.length > max) continue;
    const nm = extractProjectName(s, R);
    if (nm) return nm;
  }
  return null;
}

module.exports = { RULE_VERSION, fields, extractProjectName, projectNameFromTitle };
