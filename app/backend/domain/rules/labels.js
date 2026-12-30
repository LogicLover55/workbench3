'use strict';
/**
 * 人话标签（3.0，纯函数）——对应 2.1 rules/labels.js
 *   2.1 版在模块内 require('../config') 读配置；3.0 一律由调用方注入 R（cfg.rules）与 books（cfg.books）。
 *   D3：易税“已提交”= yishui-status.json#submitted（[10,15,20]），唯一来源；缺配即抛错。
 */
const { need, needArr, needObj, str } = require('./_kit');

const W = 'labels.json';
const dflt = (R, k) => need(R, `labels.defaults.${k}`, W);

function processType(key, R) {
  if (!key) return dflt(R, 'empty');
  const t = needObj(R, 'processTypes.types', 'process-types.json')[key];
  return (t && (t.name || t.label)) || String(key);
}
function invoiceType(code, R) {
  if (code == null || code === '') return dflt(R, 'empty');
  return needObj(R, 'deduction.typeLabels', 'deduction.json')[String(code)] || String(code);
}
function role(key, R) { return needObj(R, 'labels.roles', W)[key] || (key ? String(key) : dflt(R, 'roleOther')); }
function status(key, R) {
  const s = needObj(R, 'status.states', 'status.json')[key];
  return (s && s.label) || (key ? String(key) : dflt(R, 'empty'));
}
function draftStatus(key, R) { return needObj(R, 'labels.draftStatus', W)[key] || (key ? String(key) : dflt(R, 'empty')); }
function book(key, books, R) {
  if (!key) return dflt(R, 'empty');
  const list = needArr(books, 'books', 'books.json');
  const b = list.find(x => x.key === key);
  return (b && (b.label || b.key)) || String(key);
}
function yishui(code, R) {
  if (code == null || code === '') return dflt(R, 'yishuiNotInPool');
  const c = needObj(R, 'yishuiStatus.codes', 'yishui-status.json')[String(code)];
  return (c && c.label) || dflt(R, 'yishuiOther');
}
function yishuiStatuses(kind, R) {
  const list = needArr(R, `yishuiStatus.${kind}`, 'yishui-status.json');
  if (!list.length) throw new Error(`易税状态配置为空：yishui-status.json#${kind}`);
  return list.map(String);
}
function yishuiCertified(code, R) { return code != null && code !== '' && yishuiStatuses('certified', R).includes(str(code)); }
function yishuiSubmitted(code, R) { return code != null && code !== '' && yishuiStatuses('submitted', R).includes(str(code)); }

module.exports = { processType, invoiceType, role, status, draftStatus, book, yishui, yishuiStatuses, yishuiCertified, yishuiSubmitted };
