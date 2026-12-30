'use strict';
/**
 * 3.0 外部写网关（P5）。统一入口 submit(target, action, payload)。
 *
 *   默认 dry-run：只生成将要发送的完整报文与校验结果并落 outbox（status=dry-run / rejected），绝不发出。
 *   live 分支：仅当 app.externalWrite.enabled=true 且 mode=live 且写权不在 8686 时可达——并行期 config.js
 *   不变量锁死 enabled=false，因此生产不可达（tests/gateway/live_unreachable.test.js 证明）。
 *
 * live 机制：
 *   outbox 登记（同 target+request_hash、同业务对象 object_lock 只允许一条 pending/writing/write_unknown/verified）
 *   → 跨进程租约（v3_write_lease：持有者 + 过期）→ 写前回读（已是目标状态则不写；疑似已写则阻断）
 *   → CAS pending→writing → 节流（易税票间/步间 ≥4000ms，跨进程）→ 发送（超时/空响应 → write_unknown，禁止自动重写）
 *   → 写后独立回读校验（不一致 → failed + 补偿建议）→ 本地落库钩子（失败可由 reconcileLocal 补，绝不重发）。
 *   多步（易税重新回写/费用类型纠正）：每步一条子记录，失败自动补偿回写入前；补偿同样登记、节流、回读。
 */
const os = require('os');
const { GatewayError, AdapterError, intentHash, realClock, realSleep } = require('./util');
const catalog = require('./catalog');
const N = require('./builders/ncc');
const YB = require('./builders/yishui');
const { createDefaultAdapters } = require('./adapters');

const BANNER = '仅预览·未发送';
const DEFAULT_TIMEOUT = { ncc: 120000, yishui: 60000, oa: 1800000 };

function liveAllowed(cfg, adapters) {
  const ew = cfg && cfg.app && cfg.app.externalWrite;
  if (!ew || ew.enabled !== true || ew.mode !== 'live' || String(ew.owner) === '8686') return false;
  return Object.values(adapters || {}).every(a => a && a.kind !== 'dry-run');
}

function createGateway(opts = {}) {
  const cfg = opts.cfg;
  if (!cfg) throw new Error('createGateway 需要 cfg');
  const store = opts.store || null;
  const adapters = opts.adapters || createDefaultAdapters();
  const clock = opts.clock || realClock;
  const sleep = opts.sleep || realSleep;
  const holder = opts.holder || `${os.hostname()}:${process.pid}:${cfg.app.port}`;
  const gw = cfg.app.gateway || {};
  const leaseTtlMs = opts.leaseTtlMs || gw.leaseTtlMs || 300000;
  const timeouts = { ...DEFAULT_TIMEOUT, ...(gw.timeoutMs || {}), ...(opts.timeouts || {}) };
  const verifyGapMs = opts.verifyGapMs != null ? opts.verifyGapMs : (gw.verifyGapMs != null ? gw.verifyGapMs : 2000);
  const localApply = opts.localApply || null;
  const intervals = { yishui: {
    write: cfg.app.throttle.yishuiWriteIntervalMs,
    step: cfg.app.throttle.yishuiStepIntervalMs,
    bookkeep: cfg.app.throttle.yishuiBookkeepIntervalMs == null ? 200 : cfg.app.throttle.yishuiBookkeepIntervalMs,
    deduction: cfg.app.throttle.yishuiDeductionIntervalMs == null ? 200 : cfg.app.throttle.yishuiDeductionIntervalMs,
    accept: cfg.app.throttle.yishuiAcceptIntervalMs == null ? 200 : cfg.app.throttle.yishuiAcceptIntervalMs,
  } };
  if (!(intervals.yishui.write >= 4000 && intervals.yishui.step >= 4000)) throw new GatewayError('BAD_STATE', '易税写间隔必须 ≥4000ms（app.json#throttle）');
  if (!(intervals.yishui.bookkeep >= 0)) throw new GatewayError('BAD_STATE', '易税 bookKeep 间隔必须 ≥0（app.json#throttle.yishuiBookkeepIntervalMs）');
  if (!(intervals.yishui.deduction >= 0)) throw new GatewayError('BAD_STATE', '易税 deduction 间隔必须 ≥0（app.json#throttle.yishuiDeductionIntervalMs）');
  if (!(intervals.yishui.accept >= 0)) throw new GatewayError('BAD_STATE', '易税 accept 间隔必须 ≥0（app.json#throttle.yishuiAcceptIntervalMs）');
  const nccCtx = opts.nccCtx || N.PLACEHOLDER;
  const owner = cfg.app.externalWrite.owner;
  const events = [];
  const log = e => { events.push({ at: clock.now(), ...e }); if (opts.onEvent) opts.onEvent(e); };

  const env = () => ({ cfg, now: clock.now(), nccCtx });
  const isLive = () => liveAllowed(cfg, adapters);
  const adapterOf = t => { const a = adapters[t]; if (!a) throw new GatewayError('BAD_STATE', `缺 ${t} 适配器`); return a; };

  /** 组包 + 校验（纯计算，不落库、不发送） */
  function plan(target, action, payload) {
    const d = catalog.get(target, action);
    const e = env();
    const checks = { blockers: [], warnings: [] };
    try { const v = d.validate(payload, e) || {}; checks.blockers.push(...(v.blockers || [])); checks.warnings.push(...(v.warnings || [])); } catch (x) { checks.blockers.push(x.message); }
    let request = null;
    if (!checks.blockers.length) { try { request = d.build(payload, e); } catch (x) { checks.blockers.push(x.message); } }
    let objectId = null; let lock = null;
    try { objectId = d.objectId(payload); lock = d.lock ? d.lock(payload) : null; } catch (x) { /* 校验已报 */ }
    const THROTTLE_SCOPE = { write: '票间（全部易税写）', step: '步间（同一多步操作）', bookkeep: '票间（bookKeep 回写，幂等）', deduction: '票间（deduction 算抵扣额，幂等）', accept: '票间（accept 验收，幂等）' };
    const throttle = THROTTLE_SCOPE[d.throttle] ? { intervalMs: intervals.yishui[d.throttle], scope: THROTTLE_SCOPE[d.throttle], crossProcess: true } : null;
    const preRead = d.preRead && !checks.blockers.length ? safe(() => d.preRead(payload)) : null;
    return { def: d, target, action, label: d.label, danger: !!d.danger, multiStep: !!d.multiStep, objectType: d.objectType, objectId: objectId == null ? null : String(objectId), lock,
      requestHash: intentHash(target, action, payload), request, checks, throttle, preRead, verifyPlan: d.describeVerify ? d.describeVerify() : '', timeoutMs: timeouts[d.timeoutKey || target] };
  }
  const safe = f => { try { return f(); } catch (e) { return null; } };

  const view = (p, extra) => ({ target: p.target, action: p.action, label: p.label, danger: p.danger, multiStep: p.multiStep, objectType: p.objectType, objectId: p.objectId,
    requestHash: p.requestHash, request: p.request, checks: p.checks, throttle: p.throttle, preReadQuery: p.preRead, verifyPlan: p.verifyPlan, timeoutMs: p.timeoutMs, ...extra });

  /** 预览：纯计算，不落 outbox（供前端演练面板 / GET 接口；读接口无写副作用，审计 7.5） */
  function preview(target, action, payload) {
    const p = plan(target, action, payload);
    // 2026-12-03：原文案"并行期外部写权归 2.1"是旧状态遗留措辞，不管 owner 插值是什么字面意思
    // 都没变过。这个 preview() 函数本身设计上就是纯计算、不落库不发送的预览入口（和 isLive()
    // 实际是否可写无关），文案改成准确描述"这是预览"，不再暗示写权在别处。
    return view(p, { mode: 'dry-run', status: p.checks.blockers.length ? 'rejected' : 'dry-run', sent: false, banner: BANNER, ownerHint: '本次只预览，不会发送任何请求' });
  }

  /** 统一入口 */
  async function submit(target, action, payload, o = {}) {
    const p = plan(target, action, payload);
    const ew = cfg.app.externalWrite;
    if (!isLive()) {
      // 2026-12-03：同上，这句在 isLive()===false 时才会真正触发（当前 externalWrite.enabled=true
      // 时不会走到这里），但措辞依然不该再提"并行期"。
      const reason = '写操作已关闭';
      if (ew.mode === 'live' && ew.enabled !== true) {
        record(p, payload, { mode: 'dry-run', status: 'rejected', reason }, o);
        throw new GatewayError('LIVE_DISABLED', reason);
      }
      const status = p.checks.blockers.length ? 'rejected' : 'dry-run';
      const id = record(p, payload, { mode: 'dry-run', status, reason: status === 'rejected' ? p.checks.blockers.join('；') : reason }, o);
      log({ type: 'dry-run', target, action, id, status });
      return view(p, { mode: 'dry-run', status, outboxId: id, sent: false, banner: BANNER, ownerHint: '本次只预览，不会发送任何请求', reason });
    }
    if (!store) throw new GatewayError('BAD_STATE', 'live 写必须有 outbox');
    if (p.checks.blockers.length) {
      const id = record(p, payload, { mode: 'live', status: 'rejected', reason: p.checks.blockers.join('；') }, o);
      return view(p, { mode: 'live', status: 'rejected', outboxId: id, sent: false, reason: p.checks.blockers.join('；') });
    }
    return p.multiStep ? liveMulti(p, payload, o) : liveSingle(p, payload, o);
  }

  function record(p, payload, s, o = {}) {
    if (!store || o.record === false) return null;
    const r = store.outbox.insert({ target: p.target, action: p.action, object_type: p.objectType || 'unknown', object_id: p.objectId || '', request_hash: p.requestHash,
      request_json: { payload, request: p.request, checks: p.checks, preRead: p.preRead, throttle: p.throttle }, mode: s.mode, status: s.status, reason: s.reason || null,
      object_lock: s.mode === 'live' && s.status !== 'rejected' ? p.lock : null, parent_id: o.parentId, step_no: o.stepNo, compensation_of: o.compensationOf,
      batch_id: o.batchId, item_key: o.itemKey, holder: s.mode === 'live' ? holder : null });
    return r.id || null;
  }

  async function withLease(target, fn) {
    const l = store.lease.acquire(target, holder, leaseTtlMs);
    if (!l.ok) throw new GatewayError('LEASE_BUSY', `外部写租约被占用（${target} 由 ${l.heldBy} 持有，至 ${new Date(l.expiresAt).toISOString()}）`, { heldBy: l.heldBy });
    log({ type: 'lease', target, holder, tookOverFrom: l.tookOverFrom });
    try { return await fn(); } finally { store.lease.release(target, holder); }
  }
  const renew = target => { if (!store.lease.renew(target, holder, leaseTtlMs)) throw new GatewayError('LEASE_BUSY', `租约已丢失（${target}），停止写入`); };

  async function throttleWait(target, kind, action) {
    if (target !== 'yishui' || !kind || kind === 'none') return 0;
    const iv = intervals.yishui[kind] == null ? intervals.yishui.write : intervals.yishui[kind];
    if (kind === 'bookkeep' || kind === 'deduction' || kind === 'accept') {
      // bookKeep / deduction / accept 走独立时钟（v3_write_throttle 键 `yishui:<kind>`）：三者都是幂等写
      // （重复 same value 返回成功 / 抵扣额已有值即 noop / 验收已是 15 即 noop），与采集的异步落账限制无关。
      // 2026-12-09 实测：bookKeep 6 档 1000→0ms 全过、deduction 15 张 200ms 全过。
      // 2026-12-16（用户拍板）：accept 原走主档 4000ms，链式「deduction→bookKeep→accept」一行要 8s；
      //   与 bookKeep/deduction 同列一档，不更新主时钟。
      // 但若紧跟在 collect 等主时钟（4s 档）写之后，仍等满主间隔，避免撞进异步落账窗口；
      // 且不更新主时钟，不影响后续采集判断。
      const now = clock.now();
      let wait = 0;
      const mainLast = store.throttle.last(target);
      if (mainLast != null) wait = mainLast + intervals.yishui.write - now;
      const selfLast = store.throttle.last(`${target}:${kind}`);
      if (selfLast != null) wait = Math.max(wait, selfLast + iv - now);
      if (kind === 'accept') {
        // 验收紧跟 bookKeep / deduction 发出：与这两个动作的发送时刻也至少隔一个 accept 档，
        // 避免验收紧贴回写秒发（回读仍是旧的 10/落账未稳）。已远超过则不等。
        for (const k of ['bookkeep', 'deduction']) {
          const t = store.throttle.last(`${target}:${k}`);
          if (t != null) wait = Math.max(wait, t + iv - now);
        }
      }
      if (wait > 0) { log({ type: 'throttle', target, waitMs: wait }); await sleep(wait); }
      store.throttle.mark(`${target}:${kind}`, holder);
      return Math.max(0, wait);
    }
    // 主档（write/step，≥4000ms）：collect / upload / cancelSubmit / 多步 rewrite 步间照旧。
    const base = store.throttle.last(target);
    const wait = base == null ? 0 : base + iv - clock.now();
    if (wait > 0) { log({ type: 'throttle', target, waitMs: wait }); await sleep(wait); }
    store.throttle.mark(target, holder);
    return Math.max(0, wait);
  }

  function withTimeout(promise, ms, what) {
    let t;
    return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new AdapterError('timeout', `${what} 超时（${ms}ms）`)), ms); })]).finally(() => clearTimeout(t));
  }

  /** 发送并定性：只有能证明"没写入"（明确拒绝/未发出）才算 failed，超时/空响应/未知异常 → unknown */
  async function sendClassified(target, request, d) {
    try {
      const r = await withTimeout(adapterOf(target).send(request, { holder }), timeouts[d.timeoutKey || target], `${target} 写请求`);
      const parsed = d.parse(r);
      if (parsed.ok) return { kind: 'ok', result: parsed.result, raw: r };
      if (parsed.rejected) return { kind: 'rejected', reason: parsed.rejected, raw: r };
      return { kind: 'unknown', reason: `空响应或响应不完整：${parsed.note || '无内容'}（可能已写入）`, raw: r };
    } catch (e) {
      if (e instanceof AdapterError && (e.kind === 'rejected' || e.kind === 'not_sent')) return { kind: 'rejected', reason: `${e.kind === 'not_sent' ? '未发出' : '外部系统拒绝'}：${e.message}` };
      if (e instanceof GatewayError) throw e;
      return { kind: 'unknown', reason: e instanceof AdapterError && e.kind === 'timeout' ? `写入超时：${e.message}（可能已写入）` : `写入结果未知：${e.message}` };
    }
  }

  async function readback(target, q, d) {
    return withTimeout(adapterOf(target).readback(q, { holder }), timeouts[(d && d.timeoutKey) || target], `${target} 回读`);
  }

  /** 写后回读校验（可多次，间隔 verifyGapMs）；回读本身失败 → 抛出交给调用方定为 write_unknown */
  async function verifyAfter(d, payload, result, row) {
    const tries = d.verifyTries || 1; let vr = null; let rb = null;
    for (let i = 0; i < tries; i++) {
      if (i > 0) await sleep(verifyGapMs);
      rb = await readback(d.target, d.verifyQuery(payload, result), d);
      vr = d.verify(payload, result, rb, env(), row);
      if (vr.ok) break;
    }
    return { vr, rb };
  }

  async function afterVerified(id, result) {
    if (!localApply) { store.outbox.patch(id, { local_status: 'none' }); return 'none'; }
    try { await localApply(store.outbox.get(id), result); store.outbox.patch(id, { local_status: 'applied', local_error: null }); return 'applied'; } catch (e) { store.outbox.patch(id, { local_status: 'failed', local_error: String(e.message).slice(0, 300) }); log({ type: 'local_failed', id, error: e.message }); return 'failed'; }
  }

  async function liveSingle(p, payload, o) {
    const d = p.def;
    return withLease(p.target, async () => {
      const row = { target: p.target, action: p.action, object_type: p.objectType, object_id: p.objectId || '', request_hash: p.requestHash,
        request_json: { payload, request: p.request, checks: p.checks, preRead: p.preRead, throttle: p.throttle }, mode: 'live', status: 'pending', object_lock: p.lock, holder,
        batch_id: o.batchId, item_key: o.itemKey, parent_id: o.parentId, step_no: o.stepNo, compensation_of: o.compensationOf };
      let ins = store.outbox.insert(row);
      // 2026-12-09：写前回读判 noop 时也落一条 verified（verify_json.noop=true，没有 response_json），
      //   它只表示「当次看到易税已是目标状态」，并不代表真发过包。易税侧会被取消提交/重新采集重置
      //   （抵扣额清空、状态退回 05），沿用这条 verified 会让同一报文永久 DUPLICATE_VERIFIED、人工重试也提不上。
      //   处理：这种 noop 占位先作废（compensated，保留审计痕迹），再重新登记一遍、重新走写前回读。
      //   只对「没发过包」的 noop 生效；真写成功的 verified 仍旧照常幂等拦截。
      for (let guard = 0; ins.conflict && guard < 2; guard++) {
        const ex = ins.existing;
        // store 的 parse() 把 *_json 解析后挂到去掉后缀的键（verify_json → verify），
        // 所以这里两种形态都认，别只看 verify_json（那还是原始字符串）。
        const vj = ex && (ex.verify || (typeof ex.verify_json === 'string' ? safe(() => JSON.parse(ex.verify_json)) : ex.verify_json));
        const isNoop = !!(ex && ex.status === 'verified' && vj && vj.noop === true && !ex.response && !ex.response_json);
        /**
         * 2026-12-10 用户第 7 条：改费用类型改错了必须能改回来。
         *
         * 08 期 18 号（票 ID0027）12-10 10:58 被按单据模板改成了「材料费 133」，
         * 而凭证实际记的是「安全文明费 165」。要改回时被 object_lock（ys:221023）挡成
         * DUPLICATE_VERIFIED —— 旧的成功记录永久占锁，改错救不回来。
         *
         * 处理：多步写（costTypeFix / rewrite）已成功、且**新目标费用类型与旧记录不同**时，
         * 视为「对同一张票的再次纠正」，把旧记录作废（compensated，留审计）后重新登记。
         * 目标相同仍照常幂等拦截（防重复点）。只认多步写 + 目标值确实变了，不放开单步写。
         */
        const exReq = ex && (ex.request || (typeof ex.request_json === 'string' ? safe(() => JSON.parse(ex.request_json)) : ex.request_json));
        const exPl = exReq && exReq.payload;
        const retarget = !!(ex && ex.status === 'verified' && d.multiStep
          && exPl && exPl.costType && payload && payload.costType
          && String(exPl.costType) !== String(payload.costType));
        /**
         * 2026-12-10（审计 #1）：验收补做。成功记录会永久占锁（LIVE_HELD 含 verified），
         * 一旦易税侧被「取消验收」或被重提退回 10，再点验收就撞 DUPLICATE_VERIFIED 短路 ——
         * 返回 verified 却一次都没写，页面又变成「绿的、易税还是 10」，正是刚修完的病复发路径。
         * 处理：写前回读确认**实时状态仍是 10** → 作废旧记录（compensated，留审计）后重新登记、重走验收；
         * 状态已是 15 说明旧成功仍成立，照常幂等返回；回读失败时保守不动（不盲改、不谎报）。
         */
        let reaccept = false;
        if (!isNoop && !retarget && p.action === 'accept' && d.preRead && ex && ex.status === 'verified') {
          let rb = null;
          try { rb = await readback(p.target, d.preRead(payload), d); } catch (e) { rb = null; }
          const st = rb && rb.operateStatus != null ? String(rb.operateStatus) : '';
          reaccept = st === '10';
          if (reaccept) log({ type: 'reaccept_detected', existing: ex.id, liveStatus: st });
        }
        /**
         * 2026-12-14（用户第 6 条）：**同目标也会假绿** —— 旧成功记录写着「已写入 X」，但易税侧后来
         *   被取消验收 / 取消提交 / 人工改动，现值已经不是 X。此时幂等返回 verified 一样是假绿
         *   （页面绿、易税没数据）。accept 已有 reaccept 补做；这里补上其它易税单步写。
         *
         * 做法：目标一致时做**一次性值回读**，用动作自己的 verify 判「旧成功是否仍成立」：
         *   成立 → 照常幂等（不重发）；不成立 → 作废旧记录（compensated，留审计）后重新登记，
         *   交给正常的写前回读/写前判定决定是重发还是阻断；
         *   回读失败 → 不给结论（保守不动，不盲改也不谎报），与 accept 的既有口径一致。
         * 只对易税单步写生效（NCC / OA 的对象语义不同，不在此处加探测）。
         */
        let drift = false;
        if (!isNoop && !retarget && !reaccept && p.target === 'yishui' && p.action !== 'accept'
          && d.preRead && d.verify && ex && ex.status === 'verified') {
          /**
           * 只在「本次目标 == 旧记录目标」时才探测：目标不同属于「改目标」，单步写不许自动重发
           * （易税 15 已验收时单步改号会写出脏数据），必须让下面报 blocked、引导走「重新回写」多步。
           */
          const tg = x => ({
            costType: x && x.costType != null ? String(x.costType) : '',
            bookPeriod: x && x.bookPeriod != null ? String(x.bookPeriod) : '',
            bookNo: x && x.bookNo != null ? String(x.bookNo) : '',
          });
          const a1 = tg(exPl); const b1 = tg(payload);
          const fields = ['costType', 'bookPeriod', 'bookNo'].filter(k => a1[k] && b1[k]);
          const sameTgt = !fields.some(k => a1[k] !== b1[k]);
          if (sameTgt) {
            let rb = null;
            try { rb = await readback(p.target, d.preRead(payload), d); } catch (e) { rb = null; }
            if (rb) {
              const vr = safe(() => d.verify(payload, null, rb, env(), ex));
              drift = !(vr && vr.ok);
              if (drift) log({ type: 'drift_detected', existing: ex.id, action: p.action, diffs: vr && vr.diffs });
            }
          }
        }
        if (!isNoop && !retarget && !reaccept && !drift) break;
        store.outbox.cas(ex.id, 'verified', 'compensated', {
          reason: reaccept
            ? '作废上一次验收（易税实时状态已回到 10：被取消验收或被重提退回），本次重新验收'
            : retarget
              ? `作废上一次改费用类型（${exPl.costType} → ${payload.costType}）：同一张票按记账科目再次纠正，旧目标已不成立`
              : drift
                ? `作废上一次成功记录（${p.action}）：易税现值已不是它写的目标（被取消验收/取消提交/人工改动），旧成功不再成立`
                : `作废写前回读 noop 占位（原判：${String(ex.reason || '').slice(0, 120)}），改为重新核对`,
        });
        log({ type: reaccept ? 'reaccept_superseded' : (retarget ? 'retarget_superseded' : (drift ? 'drift_superseded' : 'noop_superseded')), existing: ex.id, target: p.target, action: p.action });
        ins = store.outbox.insert(row);
      }
      if (ins.conflict) {
        const ex = ins.existing;
        const st = ex ? ex.status : 'unknown';
        const code = st === 'verified' ? 'DUPLICATE_VERIFIED' : (st === 'write_unknown' ? 'WRITE_UNKNOWN_PENDING' : 'IN_FLIGHT');
        /**
         * 2026-12-14（用户第 6 条）：消灭单步写的假绿 —— 与 liveMulti 同一套判定。
         *
         * 病：旧记录 status='verified' 就无条件回 verified，不管旧记录写的目标是不是本次要的目标。
         *   实例：12-10 那批单步 bookKeep 写的是旧凭证号（12/6、12/7…），NCC 重排后要写 12/5，
         *   冲突短路直接报「已写入成功」（页面绿），易税其实还挂在旧号上。
         *
         * 处理：比「旧记录 payload vs 本次 payload」的**完整目标**（费用类型 + 期间 + 凭证号），
         *   只比两侧都有值的字段。一致 → 照常幂等返回 verified；不一致 → blocked 并给出双方目标，
         *   绝不谎报成功。单步写**不自动作废重发**：易税在 15 已验收时，单步 bookKeep 改号本来就发不出去，
         *   正确路径是多步「重新回写」（取消验收→取消提交→…→恢复验收），提示里直接指过去。
         * accept / deduction / cancelSubmit 这类 payload 不带目标字段 → cmp 为空 → 行为与原来完全一致。
         */
        const exReq3 = ex && (ex.request || (typeof ex.request_json === 'string' ? safe(() => JSON.parse(ex.request_json)) : ex.request_json));
        const exPl3 = exReq3 && exReq3.payload;
        const tgt3 = x => ({
          costType: x && x.costType != null ? String(x.costType) : '',
          bookPeriod: x && x.bookPeriod != null ? String(x.bookPeriod) : '',
          bookNo: x && x.bookNo != null ? String(x.bookNo) : '',
        });
        const a3 = tgt3(exPl3); const b3 = tgt3(payload);
        const cmp3 = ['costType', 'bookPeriod', 'bookNo'].filter(k => a3[k] && b3[k]);
        const sameTarget = !cmp3.some(k => a3[k] !== b3[k]);
        const okNow = !!(st === 'verified' && sameTarget);
        log({ type: 'idempotent', code, existing: ex && ex.id, sameTarget });
        return view(p, { mode: 'live', ok: okNow, status: okNow ? 'verified' : 'blocked', idempotent: true, code, outboxId: ex && ex.id, sent: false,
          reason: !sameTarget
            ? `同一对象已有写入成功的记录（outbox #${ex.id}），但它写的是 ${[a3.bookPeriod && a3.bookPeriod + '/' + a3.bookNo, a3.costType && '费用类型 ' + a3.costType].filter(Boolean).join(' · ') || '其它目标'}，与本次目标 ${[b3.bookPeriod && b3.bookPeriod + '/' + b3.bookNo, b3.costType && '费用类型 ' + b3.costType].filter(Boolean).join(' · ')} 不一致：不可幂等放行。改期间/凭证号请走「重新回写」（多步：取消验收→取消提交→补算→重提→恢复验收），不要在此重试`
            : { DUPLICATE_VERIFIED: '同一请求/同一对象已写入成功，幂等返回，不重复发送', WRITE_UNKNOWN_PENDING: '同一对象有写入结果未知的记录：必须先回读确认，禁止重写', IN_FLIGHT: '同一对象正在写入（在途）' }[code] });
      }
      const id = ins.id;
      let snapshot = null;
      if (d.preRead) {
        let rb;
        try { rb = await readback(p.target, d.preRead(payload), d); } catch (e) {
          store.outbox.cas(id, 'pending', 'failed', { reason: `写前回读失败，未发送：${e.message}` });
          return done(p, id, { sent: false });
        }
        const dec = d.preDecide ? d.preDecide(payload, rb, env()) : { decision: 'proceed' };
        snapshot = dec.snapshot || (rb && !Array.isArray(rb) ? rb : null);
        if (snapshot) store.outbox.patch(id, { snapshot_json: snapshot });
        if (dec.decision === 'block') { store.outbox.cas(id, 'pending', 'failed', { reason: dec.reason, advice_json: [dec.reason] }); return done(p, id, { sent: false }); }
        if (dec.decision === 'noop') { store.outbox.cas(id, 'pending', 'verified', { reason: dec.reason, verify_json: { ok: true, noop: true, readback: rb } }); await afterVerified(id, null); return done(p, id, { sent: false, noop: true }); }
      }
      if (!store.outbox.cas(id, 'pending', 'writing')) throw new GatewayError('BAD_STATE', `outbox ${id} 状态被并发修改`);
      try {
      renew(p.target);
      const waited = await throttleWait(p.target, d.throttle, p.action);
      store.outbox.bumpAttempt(id);
      log({ type: 'send', target: p.target, action: p.action, id });
      const s = await sendClassified(p.target, p.request, d);
      if (s.kind === 'rejected') { store.outbox.cas(id, 'writing', 'failed', { reason: s.reason, response_json: s.raw == null ? null : s.raw }); return done(p, id, { sent: true, waited }); }
      if (s.kind === 'unknown') { store.outbox.cas(id, 'writing', 'write_unknown', { reason: `${s.reason}；禁止自动重写，须先"回读确认"`, response_json: s.raw == null ? null : s.raw }); return done(p, id, { sent: true, waited }); }
      store.outbox.patch(id, { response_json: { raw: s.raw, result: s.result } });
      renew(p.target);
      let v;
      try { v = await verifyAfter(d, payload, s.result, store.outbox.get(id)); } catch (e) {
        store.outbox.cas(id, 'writing', 'write_unknown', { reason: `写后回读失败：${e.message}；结果未知，须"回读确认"` });
        return done(p, id, { sent: true, waited });
      }
      if (v.vr.ok) { store.outbox.cas(id, 'writing', 'verified', { verify_json: { ...v.vr, readback: v.rb } }); await afterVerified(id, s.result); }
      else store.outbox.cas(id, 'writing', 'failed', { reason: '写后回读校验不一致', verify_json: { ...v.vr, readback: v.rb }, advice_json: d.advice ? d.advice(payload, s.result, v.vr, store.outbox.get(id)) : [] });
      return done(p, id, { sent: true, waited });
      } catch (e) {
        // 网关自身异常（租约丢失等）：已进入 writing 的一律定为结果未知，绝不当作失败重写
        const cur = store.outbox.get(id);
        if (cur && cur.status === 'writing') store.outbox.cas(id, 'writing', 'write_unknown', { reason: `网关异常中断：${e.message}；结果未知，须"回读确认"` });
        throw e;
      }
    });
  }

  function done(p, id, extra) {
    const row = store.outbox.get(id);
    // 2026-12-09：前端 summarizeSubmit 按 s.ok 统计成败（ok/skipped/failed）。实时提交返回值原本
    // 只有 status（verified/failed/…）没有 ok，前端 filter(s=>s.ok) 恒为 0 → 明明写入并回读通过，
    // 却提示「成功 0，失败 1」。这里按状态机结论补一个布尔字段，状态仍是唯一事实来源。
    return view(p, { mode: 'live', ok: row.status === 'verified', status: row.status, outboxId: id, reason: row.reason, verify: row.verify || null, advice: row.advice || null, localStatus: row.local_status || null, snapshot: row.snapshot || null, ...extra });
  }

  /* ---------------- 多步（易税重新回写 / 费用类型纠正）---------------- */
  const stepPayload = (base, step) => ({ ...base, ...(step.args || {}) });

  async function runStep(parentId, base, step, no, compOf) {
    const req = catalog.STEP_BUILD[step.op](stepPayload(base, step), cfg);
    const hash = intentHash('yishui', `step.${step.op}`, { parentId, no, compOf: compOf || null, req });
    const ins = store.outbox.insert({ target: 'yishui', action: `step.${step.op}`, object_type: 'yishui_line', object_id: String(base.ysInvoiceId), request_hash: hash,
      request_json: { label: step.label, request: req }, mode: 'live', status: 'pending', parent_id: parentId, step_no: no, compensation_of: compOf || null, holder });
    const id = ins.id;
    store.outbox.cas(id, 'pending', 'writing');
    renew('yishui');
    const waited = await throttleWait('yishui', 'step');
    store.outbox.bumpAttempt(id);
    log({ type: 'send', target: 'yishui', action: `step.${step.op}`, id, parentId, waited });
    const s = await sendClassified('yishui', req, { parse: catalog.okResp, timeoutKey: 'yishui' });
    if (s.kind === 'rejected') { store.outbox.cas(id, 'writing', 'failed', { reason: s.reason }); return { status: 'failed', id, reason: s.reason }; }
    if (s.kind === 'unknown') { store.outbox.cas(id, 'writing', 'write_unknown', { reason: s.reason + '；禁止自动重写' }); return { status: 'write_unknown', id, reason: s.reason }; }
    let rb = null;
    try {
      await sleep(verifyGapMs);
      rb = await readback('yishui', catalog.rowQuery(base));
    } catch (e) { store.outbox.cas(id, 'writing', 'write_unknown', { reason: `写后回读失败：${e.message}` }); return { status: 'write_unknown', id, reason: e.message }; }
    if (step.expect(rb)) { store.outbox.cas(id, 'writing', 'verified', { verify_json: { ok: true, readback: rb } }); return { status: 'verified', id, rb }; }
    store.outbox.cas(id, 'writing', 'failed', { reason: `回读不符：${step.label}`, verify_json: { ok: false, readback: rb } });
    return { status: 'failed', id, rb, reason: `回读不符：${step.label}` };
  }

  async function runSteps(parentId, base, steps, compOf) {
    const out = [];
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (st.onlyIfEmpty) {
        let cur; try { cur = await readback('yishui', catalog.rowQuery(base)); } catch (e) { const last = { status: 'write_unknown', reason: `步骤前回读失败：${e.message}` }; out.push({ ...last, label: st.label }); return { ok: false, results: out, last }; }
        if (cur && cur.deductionCents != null) { out.push({ status: 'skipped', label: st.label }); continue; }
      }
      const r = await runStep(parentId, base, st, (compOf ? 100 : 0) + i + 1, compOf);
      out.push({ ...r, label: st.label });
      if (r.status !== 'verified') return { ok: false, results: out, last: r };
    }
    return { ok: true, results: out };
  }

  /** 失败后补偿：从当前回读退回写入前快照；补偿成功 → compensated，否则 failed（置顶待人工） */
  async function compensate(parentId, base, original, fromStatus) {
    let cur;
    try { cur = await readback('yishui', catalog.rowQuery(base)); } catch (e) {
      const reason = `补偿前回读失败：${e.message}；状态未知，须"回读确认"`;
      if (fromStatus === 'write_unknown') store.outbox.patch(parentId, { reason });
      else store.outbox.cas(parentId, fromStatus, 'write_unknown', { reason });
      return 'write_unknown';
    }
    const cp = YB.compensationPlan(cur, original, cfg, base);
    if (cp.blocked) {
      if (fromStatus !== 'failed') store.outbox.cas(parentId, fromStatus, 'failed', {});
      store.outbox.patch(parentId, { reason: `自动补偿不可行：${cp.blocked}`, advice_json: { priority: 'top', message: '易税票停在中间状态，须人工恢复', original, current: YB.snap(cur) } });
      return 'failed';
    }
    const r = await runSteps(parentId, base, cp.steps, parentId);
    if (fromStatus !== 'failed') store.outbox.cas(parentId, fromStatus, 'failed', {});
    if (r.ok) {
      store.outbox.cas(parentId, 'failed', 'compensated', { reason: cp.already ? '回读已是写入前状态，无需补偿' : `已自动补偿回写入前状态（${cp.steps.length} 步）`, advice_json: { priority: 'normal', message: '写入前的费用类型/期间/号/验收状态已恢复；原操作未完成，可修正后重新提交', original } });
      return 'compensated';
    }
    store.outbox.patch(parentId, { reason: `补偿失败：${(r.last && r.last.reason) || ''}`, advice_json: { priority: 'top', message: '补偿未完成，易税票停在中间状态，须按写前快照人工恢复', original, compensation: r.results } });
    return r.last && r.last.status === 'write_unknown' ? 'failed_unknown' : 'failed';
  }

  async function liveMulti(p, payload, o) {
    const d = p.def;
    return withLease('yishui', async () => {
      const rowOf = () => ({ target: 'yishui', action: p.action, object_type: p.objectType, object_id: p.objectId, request_hash: p.requestHash,
        request_json: { payload, checks: p.checks }, mode: 'live', status: 'pending', object_lock: p.lock, holder, batch_id: o.batchId, item_key: o.itemKey });
      let ins = store.outbox.insert(rowOf());
      if (ins.conflict) {
        /**
         * 2026-12-10 用户第 7 条：改费用类型改错了必须能改回来（与 liveSingle 同一套判定）。
         * 旧的成功多步写永久占 object_lock（ys:221023），新目标不同的纠正会被 DUPLICATE_VERIFIED 挡死。
         *
         * 2026-12-14（用户第 5 条）：判定扩到**完整目标**——费用类型 + 期间 + 凭证号，任一不同即视为
         *   对同一张票的再次纠正。原因：凭证号在 NCC 被重排后，2026-12-10 那批单步 bookKeep 留下的
         *   verified 记录占着锁（目标写的是旧号 6/7/9/10），而 rewrite 要改的是号、costType 没变，
         *   旧判定为 false → 直接幂等短路返回 verified，一步都没发易税，页面还显示成功（假绿）。
         *   只比**两侧都有值**的字段（costTypeFix 的 payload 不带期间/号，行为与原来一致）。
         *   目标完全相同仍照常幂等拦截。
         */
        const ex = ins.existing;
        const exPl = ex && ex.request && ex.request.payload;
        const tgtOf = x => ({
          costType: x && x.costType != null ? String(x.costType) : '',
          bookPeriod: x && x.bookPeriod != null ? String(x.bookPeriod) : '',
          bookNo: x && x.bookNo != null ? String(x.bookNo) : '',
        });
        const exT = tgtOf(exPl); const newT = tgtOf(payload);
        const cmp = ['costType', 'bookPeriod', 'bookNo'].filter(k => exT[k] && newT[k]);
        const retarget = !!(ex && ex.status === 'verified' && d.multiStep && cmp.some(k => exT[k] !== newT[k]));
        if (retarget) {
          const diffText = cmp.filter(k => exT[k] !== newT[k])
            .map(k => ({ costType: '费用类型', bookPeriod: '期间', bookNo: '凭证号' }[k] + ` ${exT[k]} → ${newT[k]}`)).join('、');
          store.outbox.cas(ex.id, 'verified', 'compensated', {
            reason: `作废上一次多步写（${diffText}）：同一张票目标已变，旧目标不再成立`,
          });
          log({ type: 'retarget_superseded', existing: ex.id, target: 'yishui', action: p.action, diff: diffText });
          ins = store.outbox.insert(rowOf());
        }
      }
      if (ins.conflict) {
        const ex = ins.existing;
        /**
         * 冲突短路绝不能对「目标不一致」的旧记录报 verified（2026-12-14：那会让页面变绿而易税没动）。
         * retarget 已覆盖多步写；这里兜底其它情形——无法确认目标一致时就报 blocked。
         */
        const exPl2 = ex && ex.request && ex.request.payload;
        const sameTarget = !!(exPl2 && payload
          && String(exPl2.costType == null ? '' : exPl2.costType) === String(payload.costType == null ? '' : payload.costType)
          && String(exPl2.bookPeriod == null ? '' : exPl2.bookPeriod) === String(payload.bookPeriod == null ? '' : payload.bookPeriod)
          && String(exPl2.bookNo == null ? '' : exPl2.bookNo) === String(payload.bookNo == null ? '' : payload.bookNo));
        const exVerifiedOk = !!(ex && ex.status === 'verified' && sameTarget);
        // 2026-12-15（用户第 4 条）：上次 rewrite 已 verified，但易税还停在 10（旧口径没补验收）——
        //   不与旧记录冲突短路，作废旧记录后走「仅验收」一步（目标字段已到位）。
        if (exVerifiedOk && p.action === 'rewrite') {
          let rbNow = null;
          try { rbNow = await readback('yishui', catalog.rowQuery(payload)); } catch (e) { rbNow = null; }
          const atTarget10 = !!(rbNow && String(rbNow.operateStatus || '') === '10'
            && String(rbNow.costType || '') === String(payload.costType)
            && String(rbNow.bookPeriod || '') === String(payload.bookPeriod)
            && String(rbNow.bookNo == null ? '' : rbNow.bookNo).trim() === String(payload.bookNo));
          if (atTarget10) {
            store.outbox.cas(ex.id, 'verified', 'compensated', { reason: '补验收：上次重新回写已到位但停在已提交待验收（10），按 2026-12-15 口径补一步验收' });
            ins = store.outbox.insert(rowOf());
          } else {
            return view(p, { mode: 'live', ok: true, status: 'verified', idempotent: true, outboxId: ex && ex.id, sent: false, code: 'DUPLICATE_VERIFIED' });
          }
        } else {
        return view(p, { mode: 'live', ok: exVerifiedOk, status: exVerifiedOk ? 'verified' : 'blocked', idempotent: true, outboxId: ex && ex.id, sent: false,
          code: ex && ex.status === 'write_unknown' ? 'WRITE_UNKNOWN_PENDING' : (ex && ex.status === 'verified' ? 'DUPLICATE_VERIFIED' : 'IN_FLIGHT'),
          reason: ex && ex.status === 'verified' && !sameTarget
            ? `同一明细行已有已成功的写入（outbox #${ex.id}），目标为 ${exPl2 && exPl2.bookPeriod}/${exPl2 && exPl2.bookNo}，与本次 ${payload.bookPeriod}/${payload.bookNo} 不同：不可幂等放行，请先核对`
            : '同一明细行已有在途/未知/已成功的多步写' });
        }
      }
      const id = ins.id;
      let rb0;
      try { rb0 = await readback('yishui', catalog.rowQuery(payload)); } catch (e) { store.outbox.cas(id, 'pending', 'failed', { reason: `写前回读失败，未发送：${e.message}` }); return done(p, id, { sent: false }); }
      if (!rb0) { store.outbox.cas(id, 'pending', 'failed', { reason: '写前回读：易税查不到这张票/明细行' }); return done(p, id, { sent: false }); }
      const original = YB.snap(rb0);
      store.outbox.patch(id, { snapshot_json: original });
      const goal = d.goal(payload, original);
      const sameTarget = String(original.costType || '') === String(goal.costType) && String(original.bookPeriod || '') === String(goal.bookPeriod) && String(original.bookNo || '') === String(goal.bookNo);
      // 2026-12-15（用户第 4 条，方案 A）：重新回写时，原状态 10（已提交待验收）的票也要补验收 → 15。
      //   原逻辑只在原状态 15 时恢复验收，原 10 改完号仍停在 10（36 号重写后易税显示「已提交待验收」）。
      //   只对 rewrite 放开；costTypeFix 保持原口径（只有原本 15 才恢复验收）。
      const wantAccept = original.operateStatus === '15' || (p.action === 'rewrite' && original.operateStatus === '10');
      if (sameTarget && !(p.action === 'rewrite' && original.operateStatus === '10')) {
        store.outbox.cas(id, 'pending', 'verified', { reason: '写前回读：费用类型/期间/号已是目标，无需重写', verify_json: { ok: true, noop: true, readback: rb0 } });
        return done(p, id, { sent: false, noop: true });
      }
      const pl = YB.planToward(original, { ...goal, operateStatus: wantAccept ? '15' : null }, cfg, payload);
      if (pl.blocked) { store.outbox.cas(id, 'pending', 'failed', { reason: pl.blocked }); return done(p, id, { sent: false }); }
      store.outbox.patch(id, { request_json: { payload, checks: p.checks, steps: pl.steps.map(s => s.label) } });
      store.outbox.cas(id, 'pending', 'writing');
      try {
      const r = await runSteps(id, payload, pl.steps, null);
      if (r.ok) {
        const fin = r.results.filter(x => x.rb).pop();
        store.outbox.cas(id, 'writing', 'verified', { verify_json: { ok: true, steps: r.results.map(x => ({ label: x.label, status: x.status })), readback: fin && fin.rb } });
        await afterVerified(id, null);
        return done(p, id, { sent: true, steps: r.results });
      }
      if (r.last.status === 'write_unknown') {
        store.outbox.cas(id, 'writing', 'write_unknown', { reason: `第 ${r.results.length} 步「${r.results[r.results.length - 1].label}」结果未知；禁止自动重写/补偿，须先"回读确认"` });
        return done(p, id, { sent: true, steps: r.results });
      }
      const c = await compensate(id, payload, original, 'writing');
      return done(p, id, { sent: true, steps: r.results, compensation: c });
      } catch (e) {
        for (const ch of store.outbox.list({ parentId: id, status: 'writing' })) store.outbox.cas(ch.id, 'writing', 'write_unknown', { reason: `网关异常中断：${e.message}` });
        const cur = store.outbox.get(id);
        if (cur && cur.status === 'writing') store.outbox.cas(id, 'writing', 'write_unknown', { reason: `网关异常中断：${e.message}；结果未知，须"回读确认"` });
        throw e;
      }
    });
  }

  /* ---------------- 回读确认（write_unknown 唯一出口）---------------- */
  async function resolveUnknown(id) {
    if (!store) throw new GatewayError('BAD_STATE', '需要 outbox');
    const row = store.outbox.get(id);
    if (!row) throw new GatewayError('NOT_FOUND', `outbox ${id} 不存在`);
    const d = catalog.get(row.target, row.action.startsWith('step.') ? 'rewrite' : row.action);
    const payload = row.request && row.request.payload;
    const q = d.multiStep ? catalog.rowQuery(payload || {}) : (d.resolveQuery ? d.resolveQuery(payload, row.response && row.response.result) : null);
    if (!isLive()) return { mode: 'dry-run', banner: BANNER, sent: false, outboxId: id, status: row.status, readbackQuery: q, note: '预览：会按此查询核对写入结果，不会连接外部系统' };
    if (row.status !== 'write_unknown') throw new GatewayError('BAD_STATE', `outbox ${id} 状态为 ${row.status}，只有 write_unknown 需要回读确认`);
    if (row.parent_id) throw new GatewayError('BAD_STATE', '多步子步骤请对父记录做回读确认');
    return withLease(row.target, async () => {
      if (d.multiStep) {
        for (const c of store.outbox.list({ parentId: id, status: 'write_unknown' })) {
          let cur = null; try { cur = await readback('yishui', q); } catch (e) { return { outboxId: id, status: 'write_unknown', reason: `回读失败：${e.message}` }; }
          store.outbox.cas(c.id, 'write_unknown', 'failed', { reason: '父操作经回读确认后统一补偿', verify_json: { readback: cur } });
        }
        const r = await compensate(id, payload, row.snapshot, 'write_unknown');
        const now = store.outbox.get(id);
        return { outboxId: id, status: now.status, result: r, reason: now.reason };
      }
      let rb;
      try { rb = await readback(row.target, q, d); } catch (e) { store.outbox.patch(id, { reason: `回读确认失败：${e.message}；仍为写入结果未知` }); return { outboxId: id, status: 'write_unknown', reason: e.message }; }
      const res = d.resolve(payload, row.response && row.response.result, rb, env());
      if (res.state === 'written') {
        store.outbox.cas(id, 'write_unknown', 'verified', { reason: '回读确认：外部系统已有这次写入，逐字段一致', verify_json: { ok: true, resolved: true, readback: rb }, response_json: { result: res.result } });
        await afterVerified(id, res.result);
      } else if (res.state === 'absent') {
        store.outbox.cas(id, 'write_unknown', 'failed', { reason: '回读确认：外部系统没有这次写入（未生效），可修正后重新提交（新请求）', verify_json: { ok: false, resolved: true, readback: rb } });
      } else store.outbox.patch(id, { reason: `回读确认无法判定：${res.note}；仍为写入结果未知，转人工` });
      const now = store.outbox.get(id);
      return { outboxId: id, status: now.status, reason: now.reason };
    });
  }

  /**
   * 2026-12-20（阶段 0 · A3）：悬挂写入回读核实。
   * 与 resolveUnknown 的区别：除 write_unknown 外，也接受卡在 writing 超过 2 分钟的记录
   * （进程被杀 / 超时未收尾，例如 id=103 从 2026-12-09 一直 writing）。核实结果三选一：
   *   已写入 → verified（并补跑本地落库钩子）；未写入 → failed（可重新提交）；判不了 → 保持原状态转人工。
   */
  async function resolveStuck(id) {
    if (!store) throw new GatewayError('BAD_STATE', '需要 outbox');
    const row = store.outbox.get(id);
    if (!row) throw new GatewayError('NOT_FOUND', `outbox ${id} 不存在`);
    if (row.status === 'write_unknown') return resolveUnknown(id);
    if (row.status !== 'writing') throw new GatewayError('BAD_STATE', `outbox ${id} 状态为 ${row.status}，不需要回读核实`);
    const ts = Date.parse(String(row.sent_at || row.updated_at || row.created_at || '').replace(' ', 'T'));
    const ageMs = Number.isFinite(ts) ? (Date.now() - ts) : Infinity;
    if (ageMs < 2 * 60 * 1000) throw new GatewayError('BAD_STATE', `outbox ${id} 写入还在进行中（${Math.round(ageMs / 1000)} 秒），请稍后再核实`);
    if (row.parent_id) throw new GatewayError('BAD_STATE', '多步子步骤请对父记录做回读核实');
    const d = catalog.get(row.target, row.action.startsWith('step.') ? 'rewrite' : row.action);
    const payload = row.request && row.request.payload;
    const q = d.multiStep ? catalog.rowQuery(payload || {}) : (d.resolveQuery ? d.resolveQuery(payload, row.response && row.response.result) : null);
    if (!isLive()) return { mode: 'dry-run', banner: BANNER, sent: false, outboxId: id, status: row.status, readbackQuery: q, note: '预览：会按此查询回读核对写入结果，不会连接外部系统' };
    return withLease(row.target, async () => {
      let rb;
      try { rb = await readback(row.target, q, d); } catch (e) {
        store.outbox.patch(id, { reason: `回读核实失败：${e.message}；仍为悬挂状态` });
        return { outboxId: id, status: 'writing', reason: e.message };
      }
      const res = (typeof d.resolve === 'function')
        ? d.resolve(payload, row.response && row.response.result, rb, env())
        : { state: 'ambiguous', note: '该动作不支持自动回读判定' };
      if (res.state === 'written') {
        store.outbox.cas(id, 'writing', 'verified', { reason: '回读核实：外部系统已有这次写入（原写入中途中断，按实际结果收口）', verify_json: { ok: true, resolved: true, readback: rb }, response_json: { result: res.result } });
        await afterVerified(id, res.result);
      } else if (res.state === 'absent') {
        store.outbox.cas(id, 'writing', 'failed', { reason: '回读核实：外部系统没有这次写入（未生效），可修正后重新提交', verify_json: { ok: false, resolved: true, readback: rb } });
      } else {
        store.outbox.patch(id, { reason: `回读核实无法判定：${res.note || ''}；仍为悬挂状态，请人工核对` });
      }
      const now = store.outbox.get(id);
      return { outboxId: id, status: now.status, reason: now.reason };
    });
  }

  /* ---------------- 服务重启恢复 / 本地落库补偿 ---------------- */
  function recover() {
    if (!store) return { writing: 0, pending: 0, batches: 0 };
    const out = { writing: 0, pending: 0, skippedActive: 0, batches: 0 };
    for (const r of store.outbox.list({ mode: 'live', status: ['writing', 'pending'], limit: 100000 })) {
      const active = store.lease.activeHolder(r.target);
      // 另一个仍在运行的进程正在写（租约有效且进程还活着），不动；本机进程已退出的租约视为失效
      if (active && active === r.holder && r.holder !== holder && !holderDead(r.holder)) { out.skippedActive++; continue; }
      if (r.status === 'writing') { store.outbox.cas(r.id, 'writing', 'write_unknown', { reason: '服务重启/进程中断：写入结果未知（可能已写入）；禁止自动重写，须"回读确认"' }); out.writing++; }
      else { store.outbox.cas(r.id, 'pending', 'failed', { reason: '服务重启/进程中断：请求未发出，已取消；可重新提交' }); out.pending++; }
    }
    for (const b of store.batch.listOpen()) { refreshBatch(b.id); out.batches++; }
    for (const t of ['ncc', 'yishui', 'oa']) { const l = store.lease.get(t); if (l && l.holder !== holder && holderDead(l.holder)) { store.lease.release(t, l.holder); out.releasedDeadLease = (out.releasedDeadLease || 0) + 1; } }
    log({ type: 'recover', ...out });
    return out;
  }

  /** 持有者是本机上已退出的进程？（holder = 主机:pid:端口）；判断不了按"仍活着"处理（保守） */
  function holderDead(h) {
    const m = String(h || '').match(/^(.*):(\d+):[^:]*$/);
    if (!m || m[1] !== os.hostname()) return false;
    const pid = Number(m[2]);
    if (pid === process.pid) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  }

  async function reconcileLocal() {
    if (!store || !localApply) return { applied: 0, failed: 0 };
    let applied = 0; let failed = 0;
    for (const r of store.outbox.list({ mode: 'live', status: 'verified', limit: 100000 })) {
      if (r.local_status !== 'failed' && r.local_status !== 'pending') continue;
      const st = await afterVerified(r.id, r.response && r.response.result);   // 只补本地落库，绝不重发外部请求
      if (st === 'applied') applied++; else failed++;
    }
    return { applied, failed };
  }

  /* ---------------- 批次（转账通知 / 备用金 / 报销汇总）---------------- */
  const BATCH = { transfer: ['oa', 'transfer.stage', x => x.candidateId], reserve: ['oa', 'reserve.stage', x => x.batchKey], reimb: ['oa', 'reimb.stage', x => `${x.cycleKey}|${x.dept}|${x.category}`] };

  function refreshBatch(batchId) {
    const items = store.outbox.list({ batchId, mode: 'live', limit: 100000 });
    const latest = new Map();
    for (const r of items) latest.set(r.item_key, r);
    const st = [...latest.values()].map(r => r.status);
    const status = st.some(s => s === 'write_unknown' || s === 'writing' || s === 'pending') ? 'write_unknown' : (st.length && st.every(s => s === 'verified') ? 'done' : 'partial');
    store.batch.setStatus(batchId, status);
    return status;
  }

  /**
   * 跑批次：项级幂等。已 verified 的项（含其它批次、按业务对象锁）跳过；write_unknown 的项不重发、等回读确认；
   * 只处理未成功项（无记录 / failed / compensated）。批次号按项集合哈希复用，重跑即同一批次。
   */
  async function runBatch(kind, items, o = {}) {
    const [target, action, keyOf] = BATCH[kind] || [];
    if (!target) throw new GatewayError('UNKNOWN_ACTION', `未知批次类型 ${kind}`);
    const keys = items.map(keyOf);
    if (new Set(keys).size !== keys.length) throw new GatewayError('BAD_PAYLOAD', '批次内有重复项（同一候选只能出现一次）');
    const hash = intentHash('batch', kind, items.map(x => [keyOf(x), intentHash(target, action, x)]).sort());
    const total = items.reduce((s, x) => s + (Number.isInteger(x.amountCents) ? x.amountCents : (x.rows || x.items || []).reduce((a, r) => a + (r.amountCents || 0), 0)), 0);
    if (!isLive()) {
      const res = [];
      for (const it of items) res.push({ itemKey: keyOf(it), ...(await submit(target, action, it, { itemKey: keyOf(it), record: o.record })) });
      return { mode: 'dry-run', banner: BANNER, kind, items: res, totalCents: total, sent: false };
    }
    let b = store.batch.byHash(kind, hash);
    const batchId = b ? b.id : store.batch.create({ kind, target, status: 'running', item_count: items.length, total_cents: total, request_hash: hash });
    if (b) store.batch.setStatus(batchId, 'running', '重跑：只处理未成功项');
    const results = [];
    for (const it of items) {
      const key = keyOf(it);
      const def = catalog.get(target, action);
      const prev = store.outbox.findLiveByLock(target, def.lock(it));
      if (prev && prev.status === 'verified') { results.push({ itemKey: key, status: 'skipped_verified', outboxId: prev.id, reason: '已暂存成功（回读确认过），重跑跳过' }); continue; }
      if (prev && ['write_unknown', 'writing', 'pending'].includes(prev.status)) { results.push({ itemKey: key, status: 'skipped_unknown', outboxId: prev.id, reason: '上次结果未知/在途：不重发，须先回读确认' }); continue; }
      try { const r = await submit(target, action, it, { batchId, itemKey: key }); results.push({ itemKey: key, status: r.status, outboxId: r.outboxId, reason: r.reason }); }
      catch (e) { results.push({ itemKey: key, status: 'error', reason: e.message, code: e.code }); if (e.code === 'LEASE_BUSY') break; }
    }
    const status = refreshBatch(batchId);
    return { mode: 'live', batchId, status, results, rerun: !!b };
  }

  return { submit, preview, plan, resolveUnknown, resolveStuck, recover, reconcileLocal, runBatch, refreshBatch, isLive, holder, events, adapters, store, catalog: catalog.list };
}

module.exports = { createGateway, liveAllowed, BANNER };
