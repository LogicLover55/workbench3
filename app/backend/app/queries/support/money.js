'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 金额归一：一律以“分”为整数存储（手册 §4 约定），杜绝浮点误差

/**
 * 元 → 分。容忍千分位、货币符号、空串、null、全角逗号。
 * 无法解析返回 null（不返回 0，避免把“缺失”当“零”）。
 */
function toCents(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  const s = String(v)
    .replace(/[,，\s]/g, '')
    .replace(/元$/, '')
    .replace(/^¥|^￥/, '');
  if (!s || s === '-' || s === '—') return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** 分 → 元（数值，两位小数），用于展示与导出 */
function toYuan(cents) {
  if (cents === null || cents === undefined) return null;
  return Number((Number(cents) / 100).toFixed(2));
}

/** 分 → 千分位字符串，如 1,234.56 */
function fmtCents(cents) {
  if (cents === null || cents === undefined) return '';
  return toYuan(cents).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 安全求和（忽略 null） */
function sumCents(list) {
  return (list || []).reduce((s, x) => s + (Number.isFinite(Number(x)) ? Number(x) : 0), 0);
}

/** 金额比较，容差默认 2 分（手册 §12.4「±2 分内视为一致」） */
function sameCents(a, b, tol = 2) {
  if (a === null || b === null || a === undefined || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) <= tol;
}

module.exports = { toCents, toYuan, fmtCents, sumCents, sameCents };
