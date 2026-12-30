'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * NCC 会话（2026-11-05）
 *
 * 为什么需要这一层：
 *   NCC 的会话是「从调试 Chrome 里借 Cookie + cowboy 密钥」得到的，落盘在
 *   ~/.workbuddy/skills/ncc-voucher-entry/scripts/ncc_api/ncc_session.json。
 *   浏览器那边登录过期 / 用户切换了登录单位之后，这份文件的签名还"看起来正常"，
 *   发请求时 NCC 直接回 HTTP 500（Tomcat 错误页）。
 *
 *   客户端只会拿返回值去解密，于是报出一句极具误导性的
 *   「解密失败: unexpected end of file」—— 实际根因是会话过期，跟解密算法没关系。
 *
 * 本模块做两件事：
 *   ① 读会话文件的年龄，判断"大概率已过期"（NCC 默认 8 小时无操作失效）；
 *   ② 调 skill 的 session.js 从 9222 重新借一次会话（要 Chrome 里 NCC 仍是登录态）。
 */
const fs = require('../support/fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('../support/deny').child_process;
const { contextBook } = require('../../../domain/rules/bookScope');

const API_DIR = require('../../../lib/selfpaths').nccApiDir(process.env.NCC_API_DIR);
const SESSION_FILE = path.join(API_DIR, 'ncc_session.json');

/** NCC 会话无操作失效时长（小时），超过就认为需要重新借 */
const STALE_HOURS = 8;

function pkOf(book) {
  try {
    const registry = require('../support/config').booksConfig();
    const key = contextBook(registry, book);
    return (key && registry.books.find(b => b.key === key)?.pk) || '';
  } catch (e) { return ''; }
}

/** 会话文件现状（不判断能否真用，只给年龄与来源） */
function info() {
  try {
    const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    const ageMin = s.ts ? Math.round((Date.now() - s.ts) / 60000) : null;
    return {
      exists: true, ts: s.ts || null, ageMin,
      stale: ageMin == null ? true : ageMin > STALE_HOURS * 60,
      tab: s.tab || null,
      path: SESSION_FILE,
    };
  } catch (e) {
    return { exists: false, stale: true, path: SESSION_FILE, error: e.message };
  }
}

/**
 * 从调试 Chrome 重新借会话。
 * @param {{book?:string, timeoutMs?:number}} opt
 * @returns {{ok:boolean, ms:number, log:string, info:object}}
 */
function refresh({ book, timeoutMs = 180000 } = {}) {
  const t0 = Date.now();
  const pk = pkOf(book);
  if (!pk) return { ok: false, ms: 0, log: '账簿未启用或缺少 NCC 账簿 PK，已跳过刷新', info: info() };
  const script = path.join(API_DIR, 'session.js');
  if (!fs.existsSync(script)) {
    return { ok: false, ms: 0, log: `找不到会话脚本：${script}`, info: info() };
  }
  const args = [script, '--pk', pk];
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true, cwd: API_DIR,
  });
  const log = String((r.stdout || '') + (r.stderr || '')).trim();
  return { ok: r.status === 0, ms: Date.now() - t0, log: log.slice(-1200), info: info() };
}

/** 这个错误像不像"会话过期/服务端 500"，值得重借会话再试一次 */
function looksLikeSessionError(msg) {
  const s = String(msg || '');
  // 2026-11-13 补：「响应为空（不是解密问题）」是 client.js 对空 body 的原话，
  // 之前不在正则里，导致会话过期被当成业务错误直接抛给用户（借款凭证写入踩到）。
  return /解密失败|unexpected end of file|HTTP\s*500|非加密响应|响应为空|不是解密问题|会话|重新登录|ECC|login/i.test(s);
}

/** 给用户看的处置建议（前端直接显示） */
function advice() {
  return '请在 Chrome 打开 NCC 并确认仍是登录状态（首页右上角显示单位名），再点「刷新 NCC 会话」；'
    + '若刚切过登录单位，切回原单位后刷新。';
}

module.exports = { info, refresh, looksLikeSessionError, advice, pkOf, SESSION_FILE, API_DIR };
