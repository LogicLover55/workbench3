'use strict';
/**
 * P5 网关只读接口（GET，均需 x-wb3-token；非 GET 由 p4.js 统一 403，除下方登记的写路由）：
 *   GET /api/v3/gateway/actions                    外部写动作清单 + 当前写权
 *   GET /api/v3/gateway/preview?key=&ids=          把页面写按钮接到网关 dry-run：将要发送的完整报文 + 校验结果（演练·未发送）
 *   GET /api/v3/gateway/readback-preview?key=&ids= "回读确认"演练：将用于写前/写后/结果未知时回读的查询
 *   GET /api/v3/gateway/outbox?status=&target=     outbox 记录（只读）
 *   GET /api/v3/gateway/precheck/deduction?oaIds=  7.5：预检只读列出待自动算抵扣的票（D8），不经网关、不提交
 * 全部为纯计算 + SELECT：不落 outbox、不写库、不连外部系统（读接口无写副作用，审计 7.5）。
 *   例外（2026-12-22）：采集类动作（oa.yishuiAction / invoices.collect）预检时，若票已入池但本地
 *   缺易税明细行，会先只读查易税把明细行补落本地缓存（ingestLines，幂等；测试进程跳过），
 *   否则本地无明细行会误报「票还没进易税池」。
 *
 * 2026-12-02 新增写接口（POST，需 x-wb3-token；仅当 cfg.app.externalWrite 为 live 且已注入 store 才真正可写）：
 *   POST /api/v3/gateway/submit   { key, ids }  真正提交：对 resolve(key, ids) 得到的每个 item 逐一调用 gw.submit()，
 *     落 outbox、走状态机（pending→writing→verified/write_unknown/failed）、按节流间隔发送、写后独立回读校验。
 *   这里不默认挂载"真实适配器"——由 createServer（server.js）决定传入什么 adapters；若未传，createGateway 内部
 *   默认是 dry-run 适配器（liveAllowed() 的双重保险之一），即使 live 配置打开也不会真的发外部请求。
 */
const { createGateway, BANNER } = require('../../gateway');
const { createSources } = require('../../gateway/sources');
const catalog = require('../../gateway/catalog');
const rt = require('../../gateway/runtime');

function createGatewayApi(cfg, db, opt = {}) {
  const S = createSources(db, cfg);
  const gwPreview = createGateway({ cfg });                 // 无 store、dry-run 适配器：只能预览
  // 2026-12-02：真正提交用的网关实例——只有传入 store 才创建；adapters 由调用方决定（server.js 传入真实适配器或留空用 dry-run）
  // 2026-12-02 P7：调用方已创建唯一实例时（opt.gateway）直接复用，不再自建第二个
  const gwSubmit = opt.gateway || (opt.store ? createGateway({ cfg, store: opt.store, adapters: opt.adapters }) : null);
  const owner = cfg.app.externalWrite.owner;
  // 2026-12-03：原文案"并行期外部写权归 2.1"是旧状态遗留措辞，不管 owner 插值是什么字面意思
  // 都没变过。这句提示的真实含义应该是"当前是否真的会发送"，交给 isLive() 的结果来说，不要
  // 预先断言"只演练不发送"（gwPreview 实例确实只能演练，但 gwSubmit 实例在 live 时会真发）。
  const hint = '本次只预览，不会发送任何请求';
  const Q = () => opt.queries || require('../../app/queries');
  const idsOf = q => String(q.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);

  const local = (label, note) => async () => ({ items: [], blockers: [], local: true, note: note || `${label}：本工作台内部操作，不写入 NCC / 易税 / OA` });

  /**
   * 2026-12-22：预检/提交「采集到易税」前，对「票已入池但本地还没有易税明细行」的票补抓一次明细。
   *   为什么：上传后自动链若异常（如收尾链子进程丢队列），票在易税池里（能查到、已采到项目），
   *   但本地 yishui_invoice_line 没落行 → yishuiCollect 组不出 collect/deduction 报文，
   *   原来直接报「本地无易税明细行：票还没进易税池，先上传入池」——票明明已入池，按钮无从下手。
   *   这里只读易税（listinfo）并把明细行落本地缓存（与同步同一套 upsert，幂等），不写易税/不写外部。
   *   测试进程（NODE_TEST_CONTEXT）跳过，保持测试零外部访问。
   */
  async function hydrateYishuiLines(invNos) {
    const nos = [...new Set((invNos || []).map(String).filter(Boolean))];
    if (!nos.length) return { tried: 0, lines: 0 };
    if (rt.inTestRunner()) return { tried: 0, lines: 0, skipped: 'test' };
    const ph = nos.map(() => '?').join(',');
    let have = new Set();
    try { have = new Set(db.prepare(`SELECT DISTINCT inv_no FROM v3_yishui_invoice_line WHERE inv_no IN (${ph})`).all(...nos).map(r => String(r.inv_no))); } catch (e) { have = new Set(); }
    const need = nos.filter(no => !have.has(no));
    if (!need.length) return { tried: 0, lines: 0 };
    try {
      const r = await require('../../localwrite/post_upload_auto').ingestLines(need);
      return { tried: need.length, lines: (r && r.lines) || 0, notes: (r && r.notes) || [] };
    } catch (e) {
      return { tried: need.length, lines: 0, error: String((e && e.message) || e).slice(0, 160) };
    }
  }
  async function hydrateForOa(oaIds) {
    const ids = (oaIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!ids.length) return { tried: 0, lines: 0 };
    const ph = ids.map(() => '?').join(',');
    let nos = [];
    try {
      nos = db.prepare(`SELECT DISTINCT i.invoice_no FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id=r.invoice_id WHERE r.oa_id IN (${ph})`).all(...ids).map(r => String(r.invoice_no));
    } catch (e) { nos = []; }
    return hydrateYishuiLines(nos);
  }
  async function hydrateForInvoices(invoiceIds) {
    const ids = (invoiceIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!ids.length) return { tried: 0, lines: 0 };
    const ph = ids.map(() => '?').join(',');
    let nos = [];
    try { nos = db.prepare(`SELECT DISTINCT invoice_no FROM v3_invoice WHERE id IN (${ph})`).all(...ids).map(r => String(r.invoice_no)); } catch (e) { nos = []; }
    return hydrateYishuiLines(nos);
  }

  const MAP = {
    'vouchers.writeDraft': async ids => merge(ids.map(i => S.nccInsert(i))),
    // 2026-12-10（用户口径）：回写 = bookKeep + 验收（10→15）。已回写到位的行只补验收。
    // 2026-12-10 晚（用户实测 10 期 26 / 11 期 13）：提交易税原来只提交、不验收，而提交成功就等于
    //   「已回写」→ 凭证判闭环 → 回写按钮消失（它是唯一带验收的动作）→ 验收永远没人触发。
    //   现改为「提交 + 回写 + 验收」一体：未提交的行照旧 bookKeep，已到本凭证期间/号的行补验收。
    //   验收仍按易税明细行逐行发，网关写前回读状态=10 才发、15 及以上不动，可逆（易税可取消验收）。
    'vouchers.writeback': async ids => merge(ids.map(i => S.yishuiWriteback(i, { withAccept: true }))),
    'vouchers.submitYishui': async ids => merge(ids.map(i => S.yishuiWriteback(i, { onlyUnsubmitted: true, withAccept: true }))),
    'vouchers.costTypeFix': async ids => merge(ids.map(i => S.yishuiCostTypeFix(i))),
    // 2026-12-22：预检前先补抓缺失的易税明细行（票已入池但本地无行时，按钮不再误报「还没进易税池」）
    'oa.yishuiAction': async ids => { await hydrateForOa(ids); return merge(ids.map(i => S.yishuiCollect({ oaId: i }))); },
    'invoices.collect': async ids => { await hydrateForInvoices(ids); return merge(ids.map(i => S.yishuiCollect({ invoiceId: i }))); },
    'invoices.poolUpload': async ids => S.yishuiUpload(ids),
    // 2026-12-03 第 5 批：建批次是**本地库写**（transfer_batch + CSV），不碰 OA。
    // 原实现把「生成批次」映射成 oa:transfer.stage（写 OA 草稿箱），与 2.1 语义相反，
    // 且不写本地批次表 → 用户以为在建批次，实际往 OA 落了草稿。改由 localwrite/batch.js 处理，
    // 这里只留说明，防止其他调用方经 /api/v3/gateway/submit 再次误写 OA。
    'transfer.batch': local('生成转账批次', '请在批次页点「生成批次」（本地生成，不碰 OA）；此处不再执行。要暂存 OA 请用批次页「执行写入 OA」'),
    'transfer.run': async ids => merge(ids.map(i => S.transferBatch(i))),
    'reserve.batch': local('生成补足批次', '请在批次页点「生成批次」（本地生成，不碰 OA）；此处不再执行。要填 OA 补足表请用批次页「执行写入 OA」'),
    'reserve.run': async ids => merge(ids.map(i => S.reserveBatch(i))),
    'reimb.runAll': async () => ({ items: [], blockers: ['报销汇总单需要从 OA 实时读取，当前无法预览'] }),
    'closing.run': local('执行结转', '月度结转暂未开放，请在 NCC 里手工结转；本次没有执行任何写入'),
    'settings.refreshNcc': local('刷新 NCC 会话', '请在设置页点「刷新 NCC 会话」；此处不再执行'),
    'sync.daily': local('每日同步', '请在页面点「每日同步」；此处不再执行'),
    'compare.refresh': local('重抓易税', '请在页面点「重抓易税」；此处不再执行'),
    'compare.refreshBalance': local('重抓 NCC 余额', '请在页面点「重抓 NCC 余额」；此处不再执行'),
    // 2026-12-09：单独验收动作已实现（易税 acceptance/accept，按明细行验收 → 15）。
    // 仍不经 2.1：ids 是「发票→待验收」清单里的本地明细行 id，由 sources.yishuiAccept 组行级 payload。
    'invoices.accept': async ids => S.yishuiAccept(ids),
  };
  function merge(list) {
    const out = { items: [], blockers: [] };
    for (const r of list) { out.items.push(...(r.items || [])); out.blockers.push(...(r.blockers || [])); if (r.target) out.target = r.target; }
    return out;
  }

  async function resolve(key, ids) {
    const f = MAP[key];
    if (f) return f(ids);
    return local(key)();
  }

  async function preview(q) {
    const key = String(q.get('key') || '');
    if (!key) return { status: 400, body: { ok: false, error: { code: 'PARAM_INVALID', message: '缺 key（页面写动作）' } } };
    const ids = idsOf(q);
    const r = await resolve(key, ids);
    const items = (r.items || []).map(it => {
      const pv = it.payload ? gwPreview.preview(it.target, it.action, it.payload) : null;
      const blockers = [...(it.preBlockers || []), ...(pv ? pv.checks.blockers : [])];
      // 2026-12-10：noop = 本地已确认"外部系统就在目标位置、没有活要干"（如易税现值已是本凭证现号）。
      // 单列一种状态，不再混进 blocked——否则页面汇总会把"无需回写"显示成"阻断"，用户以为失败。
      const status = it.noop ? 'noop' : (blockers.length ? 'blocked' : 'ready');
      return { label: it.label, target: it.target, action: it.action, status, noop: !!it.noop, note: it.note || null, blockers, warnings: [...(it.warnings || []), ...(pv ? pv.checks.warnings : [])],
        local: it.local || null, subject: it.subject || null, preview: pv };
    });
    return { ok: true, data: { banner: BANNER, ownerHint: hint, sent: false, live: gwPreview.isLive(), key, ids, local: !!r.local, note: r.note || null, blockers: r.blockers || [], target: r.target || null,
      summary: { total: items.length, ready: items.filter(x => x.status === 'ready').length, blocked: items.filter(x => x.status === 'blocked').length, noop: items.filter(x => x.status === 'noop').length }, items } };
  }

  async function readbackPreview(q) {
    const key = String(q.get('key') || ''); const ids = idsOf(q);
    const r = await resolve(key, ids);
    const items = (r.items || []).filter(it => it.payload).map(it => {
      const d = catalog.get(it.target, it.action);
      const safe = f => { try { return f(); } catch (e) { return { error: e.message }; } };
      return { label: it.label, target: it.target, action: it.action,
        preRead: d.preRead ? safe(() => d.preRead(it.payload)) : null,
        verifyQuery: d.verifyQuery ? safe(() => d.verifyQuery(it.payload, { pk: '<写入响应 pk>', fdId: '<暂存响应 fdId>', invoices: [] })) : null,
        resolveQuery: d.resolveQuery ? safe(() => d.resolveQuery(it.payload, null)) : (d.multiStep ? catalog.rowQuery(it.payload) : null),
        rule: '写入超时或空响应 → write_unknown：禁止自动重写，必须先按 resolveQuery 回读确认；确认已写入 → verified，确认未写入 → failed（可重新提交新请求），无法判定 → 保持 write_unknown 转人工' };
    });
    return { ok: true, data: { banner: BANNER, ownerHint: hint, sent: false, key, items, note: '预览核对内容：只显示将要查询的内容，不会连接外部系统' } };
  }

  function outbox(q) {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name='v3_external_write'").get();
    if (!has) return { ok: true, data: { total: 0, items: [] } };
    const w = []; const a = [];
    if (q.get('status')) { w.push('status=?'); a.push(q.get('status')); }
    if (q.get('target')) { w.push('target=?'); a.push(q.get('target')); }
    const lim = Math.min(500, Math.max(1, Number(q.get('limit')) || 100));
    const rows = db.prepare(`SELECT id, target, action, object_type, object_id, mode, status, reason, request_hash, created_at, updated_at FROM v3_external_write ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...a, lim);
    const by = db.prepare('SELECT mode, status, count(*) n FROM v3_external_write GROUP BY 1,2').all();
    return { ok: true, data: { total: rows.length, byStatus: by, items: rows } };
  }

  const ROUTES = {
    '/api/v3/gateway/actions': () => ({ ok: true, data: { banner: BANNER, ownerHint: hint, live: gwPreview.isLive(), externalWrite: cfg.app.externalWrite, throttle: cfg.app.throttle, actions: catalog.list().filter(a => !a.action.startsWith('step.')) } }),
    '/api/v3/gateway/preview': preview,
    '/api/v3/gateway/readback-preview': readbackPreview,
    '/api/v3/gateway/outbox': outbox,
    '/api/v3/gateway/precheck/deduction': q => ({ ok: true, data: S.deductionCandidates(idsOf(new URLSearchParams({ ids: q.get('oaIds') || '' }))) }),
  };
  const has = p => Object.prototype.hasOwnProperty.call(ROUTES, p);
  async function handle(method, p, q) {
    if (method !== 'GET' || !has(p)) return null;
    const out = await ROUTES[p](q);
    if (out && out.status && out.body) return out;
    return { status: 200, body: out };
  }

  /* -------- 2026-12-02 新增：真正提交 -------- */
  const WRITE_ROUTES = new Set(['/api/v3/gateway/submit']);
  const hasWrite = p => WRITE_ROUTES.has(p);
  /**
   * POST /api/v3/gateway/submit  body: { key, ids }
   * 对 resolve(key, ids) 得到的每个 item 逐一提交：item.payload 为空（local 动作 / 缺前置条件）的跳过并在结果里标注。
   * 不在 gwSubmit（store 未注入）时，一律报 LIVE_DISABLED 对应的拒绝，不会"假装成功"。
   */
  async function handleWrite(p, q, body) {
    if (p !== '/api/v3/gateway/submit') return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: `未登记的写接口：${p}` } } };
    const key = String((body && body.key) || '');
    const ids = Array.isArray(body && body.ids) ? body.ids.map(String).slice(0, 50) : [];
    if (!key) return { status: 400, body: { ok: false, error: { code: 'PARAM_INVALID', message: '缺 key（写动作标识）' } } };
    if (!gwSubmit) return { status: 403, body: { ok: false, error: { code: 'LIVE_DISABLED', message: `外部写未启用真正提交（store 未注入，仅能预览）；${hint}` } } };
    const r = await resolve(key, ids);
    // 2026-12-03 接线修复：local 类动作（3.0 未接入的执行链）原来返回 ok:true + local:true，
    // 前端会当作"成功"提示并关闭确认框，实际一次写入都没有——这是假成功。改为 409 + LOCAL_NOOP，
    // 把"没做"如实告诉用户。preview 接口仍按 local 展示说明（演练面板需要它）。
    if (r.local) return { status: 409, body: { ok: false, error: { code: 'LOCAL_NOOP', message: r.note || `${key}：本次没有执行任何写入`, local: true, note: r.note || null } } };
    // 2026-12-07：假成功止血。reimb.runAll / invoices.accept 的 MAP 返回 items:[] + blockers:[…]，
    // 下面的 for 循环空转，直接返回 200 ok:true + submitted:[]，前端 summarizeSubmit 当成"已提交"、
    // 确认框关闭——用户看到的就是"点了成功、其实一件事都没做"。与 LOCAL_NOOP 同一原则：如实返回 409。
    if (!(r.items || []).length && (r.blockers || []).length) {
      return { status: 409, body: { ok: false, error: { code: 'NO_ITEMS', message: r.blockers.join('；'), blockers: r.blockers } } };
    }
    const results = [];
    for (const it of (r.items || [])) {
      if (!it.payload) { results.push({ label: it.label, target: it.target, action: it.action, skipped: true, noop: !!it.noop, reason: it.noop ? (it.note || '外部系统已在目标位置，无需回写') : ((it.preBlockers || []).join('；') || '缺 payload，未提交') }); continue; }
      if ((it.preBlockers || []).length) { results.push({ label: it.label, target: it.target, action: it.action, skipped: true, reason: it.preBlockers.join('；') }); continue; }
      try {
        const out = await gwSubmit.submit(it.target, it.action, it.payload, { objectType: it.objectType, objectId: it.objectId });
        results.push({ label: it.label, target: it.target, action: it.action, ...out });
      } catch (e) {
        results.push({ label: it.label, target: it.target, action: it.action, ok: false, error: e.message, code: e.code || 'INTERNAL' });
      }
    }
    return { status: 200, body: { ok: true, data: { key, ids, local: false, blockers: r.blockers || [], submitted: results } } };
  }

  return { has, handle, hasWrite, handleWrite, paths: [...Object.keys(ROUTES).map(p => 'GET ' + p), ...[...WRITE_ROUTES].map(p => 'POST ' + p)], MAP_KEYS: Object.keys(MAP) };
}

module.exports = { createGatewayApi };
