'use strict';
/**
 * 3.0 原生：关键词搜索条件的统一口径（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/searchSql.js（纯函数，无数据库依赖）。
 *
 * 金额在界面上是带千分位的（1,100.00），用户只会敲 1100：
 *   1) 文本列原样 LIKE
 *   2) 去掉千分位后再 LIKE
 *   3) 关键词里的数字按金额匹配（精确到分 + printf 元部分匹配）
 * 文本列一律用 IFNULL 包住，避免 NULL 让 LIKE 变 NULL 把整行筛掉。
 */
function stripThousands(s) {
  return String(s == null ? '' : s).replace(/[,，\s]/g, '');
}

function keywordClause(cols, kw, opt = {}) {
  const raw = String(kw == null ? '' : kw).trim();
  if (!raw) return null;

  const plain = stripThousands(raw);
  const conds = [];
  const args = [];

  for (const c of cols) {
    conds.push(`IFNULL(${c},'') LIKE ?`);
    args.push(`%${raw}%`);
  }
  if (plain && plain !== raw) {
    for (const c of cols) {
      conds.push(`REPLACE(REPLACE(REPLACE(IFNULL(${c},''),',',''),'，',''),' ','') LIKE ?`);
      args.push(`%${plain}%`);
    }
  }
  const amountCols = opt.amountCols || [];
  const looksAmount = /^[¥￥]?[\d,，.\s]*\d[\d,，.\s]*元?$/.test(raw);
  const digits = raw.replace(/[^\d.]/g, '');
  const cents = looksAmount && digits ? Math.round(Number(digits) * 100) : NaN;
  if (amountCols.length && Number.isFinite(cents) && cents > 0 && Number.isSafeInteger(cents)) {
    for (const c of amountCols) {
      conds.push(`${c} = ?`);
      args.push(cents);
      conds.push(`printf('%.2f', IFNULL(${c},0)/100.0) LIKE ?`);
      args.push(`%${digits}%`);
    }
  }

  return { sql: '(' + conds.join(' OR ') + ')', args };
}

module.exports = { keywordClause, stripThousands };
