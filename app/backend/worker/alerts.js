'use strict';
/**
 * 定时任务提醒存档（2026-12-11 新建）
 *
 * 为什么单独落一个 JSON 而不是只写 job_run：
 *   job_run 里 status 为 'ok' + warn 非空（如「1 个数据源未完成」）时，前端只看 last_status
 *   分辨不出"跑过但效果不完整"。这里把定时任务失败/带告警的结论单独存一份，供：
 *     ① 侧栏红字提醒（GET /api/v3/job-alerts）
 *     ② 桌面 toast（scheduler.notifyJob 调 tools/notify_toast.ps1）
 *   只记定时触发（schedule/catchup），手动同步不写、不弹 —— 前端已有必须点「知道了」的结果框。
 *
 * 文件位置：app/data/job_alerts.json，最多保留 60 条（新在前）。
 * 2026-12-14（用户要求）：每条带稳定 id + level（error/warn/info）+ ackAt；
 *   前端「常驻横幅」按 ackAt 判断，不点「知道了」就一直显示。
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE = () => path.join(__dirname, '..', '..', 'data', 'job_alerts.json');
const KEEP = 60;

function readAll() {
  try {
    const a = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch (_) { return []; }
}

function writeAll(list) {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.writeFileSync(FILE(), JSON.stringify(list.slice(0, KEEP), null, 1));
    return true;
  } catch (_) { return false; /* 提醒写不进去不影响调度本身 */ }
}

function append(entry) {
  const list = readAll();
  const src = entry || {};
  const id = String(src.id || `${Date.now()}-${src.jobKey || 'job'}`);
  const row = Object.assign({ level: 'warn', ackAt: null }, src);
  row.id = id;
  if (!row.level) row.level = 'warn';
  if (row.ackAt === undefined) row.ackAt = null;
  list.unshift(row);
  writeAll(list);
}

/**
 * 按 id 前缀替换（同日同任务只保留最新一条）；entry 为 null/空则删除匹配项。
 * 2026-12-18：凭证预演原来按固定日 id 去重，用户点过「知道了」后同日新出现的阻断
 * 不会再弹，连上内网重跑成功后旧提醒也不会撤；改为每次用内容签名生成新 id 并替换当天旧条：
 *   - 内容没变 → id 不变 → 前端本地 ack 仍有效，不重复打扰；
 *   - 内容变了（新阻断/阻断变化/环境跳过消失）→ 新 id → 横幅重新弹出；
 *   - 全部通过 → 传 null → 撤掉当天提醒。
 */
function replaceByPrefix(prefix, entry) {
  const p = String(prefix || '');
  const list = readAll().filter(x => !(x && p && String(x.id || '').startsWith(p)));
  let row = null;
  if (entry) {
    const src = entry || {};
    row = Object.assign({ level: 'warn', ackAt: null }, src);
    row.id = String(src.id || `${Date.now()}-${src.jobKey || 'job'}`);
    if (!row.level) row.level = 'warn';
    if (row.ackAt === undefined) row.ackAt = null;
    list.unshift(row);
  }
  writeAll(list);
  return row;
}

/** 最近 hours 小时内的提醒（新在前），供前端侧栏用 */
function recent(hours = 24) {
  const cut = Date.now() - hours * 3600 * 1000;
  return readAll().filter(x => {
    const t = Date.parse(String((x && x.at) || '').replace(' ', 'T'));
    return Number.isFinite(t) && t >= cut;
  });
}

module.exports = { append, replaceByPrefix, recent, readAll, FILE };
