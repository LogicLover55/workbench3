'use strict';
/**
 * 3.0 原生：OA「我的流程」快照读取（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/fetchers/oa.js#fetchDone({mode:'snapshot'})。
 * 只读本地快照 data/v21_snapshot/oa_myflow.json，不抓取、不连 OA；
 * 过滤口径与 2.1 一致：已办结（有结束时间且状态为结束/归档），
 * 例外放行「收工程款 / 内部资金转账」的在途单（作废/废弃/草稿/驳回/退回/终止不算）。
 */
const fs = require('node:fs');
const path = require('node:path');
const cfgMod = require('./config');
const classify = require('./rules').processClassify;
const { SNAPSHOT } = require('./paths');

const MYFLOW = path.join(SNAPSHOT, 'oa_myflow.json');
const OPEN_TYPES = new Set(['receipt', 'transfer']);

function projectOf(title, books) {
  return cfgMod.matchBook(title, books) || '其他';
}

function categoryOf(title) {
  const t = String(title || '');
  if (/报销/.test(t)) return '报销';
  if (/合同结算|ERP-/.test(t)) return '合同结算';
  return '其他';
}

function isDone(x) { return !!(x.endTime && /结束|归档/.test(x.status || '')); }

function isOpenUsable(x) {
  const st = String(x.status || '');
  if (/废弃|作废|草稿|驳回|退回|终止/.test(st)) return false;
  return OPEN_TYPES.has(classify.classify(x.title, x.docNo));
}

/** 读取快照并标准化为与 2.1 fetchDone 相同的结构 */
function fetchDone({ mode = 'snapshot' } = {}) {
  if (mode !== 'snapshot') throw new Error('3.0 只读查询层只支持 snapshot 模式（抓取走 backend/fetchers/oa/*）');
  if (!fs.existsSync(MYFLOW)) throw new Error(`抓取输出缺失：${MYFLOW}`);
  const st = fs.statSync(MYFLOW);
  const j = JSON.parse(fs.readFileSync(MYFLOW, 'utf8'));
  if (!j || !Array.isArray(j.rows)) throw new Error('oa_myflow.json 结构异常：缺少 rows');

  const books = cfgMod.load().books.books || [];
  const done = j.rows.filter(x => isDone(x) || isOpenUsable(x));
  const openKept = done.filter(x => !isDone(x));
  const rows = done.map(x => ({
    fdId: x.fdId,
    title: x.title,
    docNo: x.docNo,
    person: x.person,
    createTime: x.createTime,
    endTime: x.endTime,
    status: x.status,
    node: x.node,
    project: projectOf(x.title, books),
    category: categoryOf(x.title),
    mydoc: x.mydoc,
  }));
  return {
    rows,
    meta: {
      fetchedAt: j.fetchedAt || null,
      total: rows.length,
      scanned: j.rows.length,
      openInProgress: openKept.length,
      byType: j.meta || null,
      capturedAt: st.mtime.toISOString(),
    },
    raw: { path: MYFLOW, hashSource: rows },
  };
}

module.exports = { fetchDone, isDone, isOpenUsable, projectOf, categoryOf, MYFLOW };
