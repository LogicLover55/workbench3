'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 制单日期统一口径（2026-11-12 用户第 1 条，铁律）
 *
 * **工作台所有生成凭证的模板，制单日期一律＝生成当天。**
 * 禁止从业务日期、单据完成日、转账发起日、期间、上一张凭证等任何来源推断日期。
 * 唯一例外：用户在草稿里手改「制单日期」（那是人工指定，不是模板推断）。
 *
 * 实现注意：只用本地时区。toISOString 给的是 UTC，早上 8 点前会算成昨天。
 */

/** 本地「今天」YYYY-MM-DD */
function todayLocal(now) {
  const t = (now instanceof Date) ? now : new Date();
  const p = n => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

/** 规范成 YYYY-MM-DD；不像日期就返回 null（不猜、不兜底） */
function ymd(v) {
  const s = String(v == null ? '' : v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** 制单日期 → 期间（YYYY-MM）与会计年度 */
function periodOf(date) {
  const d = ymd(date);
  return d ? { year: Number(d.slice(0, 4)), period: d.slice(0, 7) } : null;
}

module.exports = { todayLocal, ymd, periodOf };
