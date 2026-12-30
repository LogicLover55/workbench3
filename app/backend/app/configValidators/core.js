'use strict';
// 配置校验 · 核心：应用级不变量（端口/鉴权/外部写/节流/路径边界）、账簿注册表、外部事实
const { req, isInt } = require('./_util');

/** 用户裁决（2026-11-25）作为不可违背的不变量：app.json 与路径边界 */
function app(c) {
  const a = c.app;
  req(isInt(a.port) && a.port > 0, 'app.port 必须为整数');
  req(a.port !== 8686, 'app.port 不能为 8686（2.1 占用）');
  req(a.host === '127.0.0.1', 'app.host 只允许 127.0.0.1');
  req(typeof a.db === 'string' && a.db, 'app.db 必填');
  req(a.thresholds && a.thresholds.amountToleranceCents === 0, '裁决：金额容差必须为 0（app.thresholds.amountToleranceCents）');
  req(a.externalWrite && typeof a.externalWrite.enabled === 'boolean', 'app.externalWrite.enabled 必须为布尔');
  req(['dry-run', 'live'].includes(a.externalWrite.mode), 'app.externalWrite.mode 只能是 dry-run / live');
  req(!(a.externalWrite.enabled && a.externalWrite.owner === '8686'), '并行期外部写权归 8686，3.0 不得 enabled=true');
  req(a.throttle && a.throttle.yishuiWriteIntervalMs >= 4000 && a.throttle.yishuiStepIntervalMs >= 4000, '易税写间隔必须 ≥4000ms');
  // 2026-12-09：bookKeep（回写期间/凭证号）是幂等更新，与 collect 的异步落账限制无关。
  // 2.1 时代 bookKeep 一直背靠背发送（88 张 0 失败），2026-12-09 用 11 期 83 号凭证实测
  // 6 档（1000→0ms）全部通过，下限是 HTTP 往返 75~92ms，故单列一档，不受 ≥4000 约束。
  req(a.throttle.yishuiBookkeepIntervalMs == null
    || (isInt(a.throttle.yishuiBookkeepIntervalMs) && a.throttle.yishuiBookkeepIntervalMs >= 0),
  '易税 bookKeep 间隔必须为 ≥0 的整数（缺省按 200ms）');
  // 2026-12-09：deduction（算抵扣额）同属写前幂等动作，不在 11-10 那次「连采第二张必失败」的
  // collect 异步落账链路上。实测 15 张 / 200ms 连发全过（间隔 254~284ms，请求 49~70ms），故单列一档。
  req(a.throttle.yishuiDeductionIntervalMs == null
    || (isInt(a.throttle.yishuiDeductionIntervalMs) && a.throttle.yishuiDeductionIntervalMs >= 0),
  '易税 deduction 间隔必须为 ≥0 的整数（缺省按 200ms）');
  // 2026-12-16：accept（验收 10→15）单列一档，与 bookKeep/deduction 同级；全书口径不变，仍留在主档。
  req(a.throttle.yishuiAcceptIntervalMs == null
    || (isInt(a.throttle.yishuiAcceptIntervalMs) && a.throttle.yishuiAcceptIntervalMs >= 0),
  '易税 accept 间隔必须为 ≥0 的整数（缺省按 200ms）');
  req(a.nccSession && a.nccSession.freshMs === 3600000, 'F-037：NCC 会话新鲜阈值统一为 1 小时');
  // 2026-12-02 整合为 FinanceWorkbench 单一目录后更新：原规则硬编码禁止 ../workbench(2)，
  // 是旧的三目录并列结构下防止 3.0 误读 workbench/workbench2 原始目录的边界检查。新结构下
  // app.db 允许且应当指向同级的 ../data/live.db（生产库唯一存放处），所以改为更通用的检查：
  // 不允许路径向上超出 FinanceWorkbench 根目录（即 .. 最多用一层，且只能落在 app 的兄弟目录里，
  // 不能有 ../.. 这类再往上跳的写法），仍然拦住"引用任意上级目录"的风险，但不再卡死 ../data。
  const pathVals = [a.db, a.auth && a.auth.tokenFile, a.v1 && a.v1.dir, a.v1 && a.v1.dataDir].filter(Boolean);
  for (const p of pathVals) {
    req(!/\.\.[\\/]+\.\./.test(p), `3.0 配置路径不得向上跳出 FinanceWorkbench 根目录（不允许多层 ..）：${p}`);
  }
}

/** 账簿注册表（books.json） */
function books(c) {
  const list = c.books.books;
  // 2026-12-20 阶段 7：解开「必须正好四本」硬编码 → 至少 1 本、key/pk 唯一；新增账套由「新建账套」向导写入
  req(Array.isArray(list) && list.length >= 1, 'books.json 至少需要一本账簿');
  const seenKeys = new Set(); const seenPks = new Set();
  for (const b of list) {
    req(b.key && /^[a-z][a-z0-9_]*$/.test(String(b.key)), `账簿 key 非法：${b.key || '?'}（小写字母开头，只含小写字母 / 数字 / 下划线）`);
    req(!seenKeys.has(b.key), `账簿 key 重复：${b.key}`); seenKeys.add(b.key);
    req(b.pk && b.ncc && b.ncc.orgPk, `账簿 ${b.key || '?'} 缺 key/pk/ncc.orgPk`);
    req(!seenPks.has(b.pk), `账簿 pk 重复：${b.pk}（${b.key}）`); seenPks.add(b.pk);
    req(b.yishui && /^\d+$/.test(String(b.yishui.proId || '')), `账簿 ${b.key} 缺 yishui.proId`);
  }
  const preferred = c.books.scope?.defaultBook;
  if (preferred !== undefined) {
    req(list.some(b => b.key === preferred && b.inScope), 'books.json 的 scope.defaultBook 必须是范围内已登记的账簿');
  }
  // 既有账套的回归保护（2026-11-11 用户裁决）：只对存在的 key 校验，新增账套不受此约束
  const kz = list.find(b => b.key === 'proj_d');
  if (kz) req(kz.yishui.proId === '9003', 'F-086：枫林只取易税项目 9003');
  const fn = list.find(b => b.key === 'proj_b');
  if (fn) req(fn.yishui.proId === '9004', 'F-080：竹溪易税项目为 9004');
}

/** 外部事实登记（external-facts.json） */
function facts(c) {
  const list = c.facts;
  req(Array.isArray(list) && list.length > 0, 'external-facts.json 为空');
  const ids = new Set();
  for (const f of list) { req(!ids.has(f.id), `external-facts 重复 id ${f.id}`); ids.add(f.id); }
}

module.exports = { app, books, facts };
