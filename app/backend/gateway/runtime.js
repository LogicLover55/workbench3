'use strict';
/**
 * 网关运行时句柄（2026-12-02 P7 新建）
 *
 * 背景：P7 批次要把 11 条业务路由接到已注册的外部写动作上。这些路由在 dispatch/localwrite 这一层
 * 处理，但"带 store + 真实适配器的网关实例"是在 server.js 里创建的（只有那里才知道是否 live、
 * 是否注入可写连接）。之前只有一个实例在 p4.js 内部创建，dispatch 拿不到。
 *
 * 做法：server.js 创建**唯一一个**网关实例（store + 真实适配器），既交给 p4（/api/v3/gateway/submit），
 * 也登记到这里（P7 业务路由使用）。刻意只创建一个：网关的租约持有者是 `主机:pid:端口`，同进程两个
 * 实例虽然 holder 相同不会互锁，但 outbox/节流状态读的是同一张表，多实例只会让"谁在写"更难追踪。
 *
 * 未初始化时（例如单测直接 require dispatch 而不起 server）一律抛 LIVE_DISABLED：
 * 明说"没有网关，不能真实写"，不静默降级成 dry-run 假装成功。
 */

let _gw = null;
let _store = null;

function set(gw, store) { _gw = gw || null; _store = store || null; }
function clear() { _gw = null; _store = null; }
function gateway() { return _gw; }
function store() { return _store; }
function isLive() { return !!(_gw && _gw.isLive && _gw.isLive()); }

/** 测试进程内禁止真实外部写：node --test 会给子进程设 NODE_TEST_CONTEXT */
function inTestRunner() { return !!process.env.NODE_TEST_CONTEXT; }

function err(code, message, extra) { return Object.assign(new Error(message), { code }, extra || {}); }

/**
 * 业务路由调用网关的统一入口。
 * - 未初始化 → LIVE_DISABLED（HTTP 403），不是静默 dry-run
 * - dry-run 模式下（配置没开 live）→ 网关自己返回 dry-run 视图，不发送
 * - 测试进程 → EXTERNAL_DENIED，防止"跑一次测试"变成"对易税/NCC/OA 发一次真实写"
 */
async function submit(target, action, payload, opt) {
  if (inTestRunner()) {
    throw err('EXTERNAL_DENIED', `测试进程内禁止真实外部写（${target}:${action}）：请在隔离/演练模式下验证，或由审计方在离线环境跑`);
  }
  if (!_gw) {
    throw err('LIVE_DISABLED', '外部写网关未初始化：只有经 server.js 启动的实例才能提交外部写（单测/脚本直调 dispatch 没有网关）');
  }
  return _gw.submit(target, action, payload, opt || {});
}

/** 任何会真正连外部系统（读也算）的处理函数，入口先调这个：测试进程里直接拒绝 */
function assertNoExternal() {
  if (!inTestRunner()) return;
  throw err('EXTERNAL_DENIED', '测试进程内禁止连接外部系统（NCC/易税/OA）：请用演练/隔离方式验证，或由审计方在离线环境跑');
}

/**
 * 子进程（bin/job-runner.js 跑同步）自建网关实例（2026-12-08 新增）
 *
 * 为什么需要：网关实例只在 server.js 里创建过，而每日同步跑在 job-runner 子进程里，
 * 子进程调 rt.submit 会一路撞到 LIVE_DISABLED —— 于是"同步收尾自动算抵扣额"永远跑不起来。
 *
 * 多实例安全性：租约（v3_write_lease）与节流（v3_write_throttle）都落在同一张库表上，
 * 按 target='yishui' 全局互斥，跨进程同样生效。子进程与 server 同时写时，后来者拿到
 * LEASE_BUSY 直接放弃本轮（不排队、不重试），不会出现两边同时向易税发同一张票。
 *
 * 只在 externalWrite 为 live+enabled 时建实例；其余情况返回 null（调用方按"不能写"处理，
 * 不静默假装成功）。测试进程一律拒绝。
 */
let _localDb = null;
function ensureLocal(cfg) {
  if (_gw) return _gw;
  if (inTestRunner()) throw err('EXTERNAL_DENIED', '测试进程内禁止真实外部写：子进程网关不建实例');
  const ew = cfg && cfg.app && cfg.app.externalWrite;
  if (!(ew && ew.enabled === true && ew.mode === 'live')) return null;
  const dbm = require('../repo/db');
  const { createStore } = require('./store');
  const { createGateway } = require('./index');
  const { createRealAdapters } = require('./adapters');
  _localDb = dbm.open(cfg, { write: true });
  _store = createStore(_localDb, { clock: { now: () => Date.now() } });
  // 2026-12-09：子进程写入同样要回写本地（与 server.js 同一钩子，按 target 分发 NCC / 易税）
  const { applyLocalWrite } = require('../localwrite/yishui_apply');
  _gw = createGateway({ cfg, store: _store, adapters: createRealAdapters(cfg), localApply: applyLocalWrite });
  return _gw;
}

/** 子进程用完关连接（server 内不要调，那会把线上网关的连接关掉） */
function closeLocal() {
  if (!_localDb) return;
  try { _localDb.close(); } catch (e) { /* ignore */ }
  _localDb = null; _gw = null; _store = null;
}

module.exports = { set, clear, gateway, store, isLive, inTestRunner, submit, preview, assertNoExternal, ensureLocal, closeLocal, err };

/** 演练/预检：不需要 store（纯计算 + 可选写前回读查询），未初始化时抛错而不是返回假成功 */
function preview(target, action, payload) {
  if (!_gw) throw err('LIVE_DISABLED', '外部写网关未初始化：预检需要经 server.js 启动的实例');
  return _gw.preview(target, action, payload);
}
