'use strict';
/**
 * 动作注册表 · 专项接管类（kind:'ops'）——2026-12-16 收口第三步。
 *
 * 背景：这些接口在 routes.js 里 target 是 'oa' / 'ncc' / 'yishui'（或虽是 'wb' 但要做额外事），
 * 走不到 localwrite 的 target==='wb' 通用分流，原来全堆在 api/dispatch.js 里一长串按位置判断的
 * if 链里（closing / sync.daily / 余额刷新 / 候选刷新 / v3.recalc / ncc-session / transferDocsBatch /
 * reimb 三条 / invoice-upload 两条 / form-invoice / aux-fill / entrust 九条），新增一条要同时改
 * dispatch 与 routes，漏改就是 404 或误 403。现在每条只在这里声明一次：
 *   { id, method, path, kind:'ops', target, v3, desc, gate?, handler(ctx) }
 *   - routes.js 用 actions.route(id) 原地展开路由行；
 *   - dispatch.js 在 localwrite 分流前统一找表：method + route.path 命中且 gate(ctx) 为真 → 接管；
 *   - gate 为假时不接管，继续落回 writeDenied（403）——write403 通用循环带 {apply:true} 打过来不会
 *     触发真实外部抓取/建单；run/verify 类真正的二级闸门仍在业务层。
 *
 * 与 localwrite 的区别：ops 里 handler 可以起子进程 / 读本机文件 / 走本机 CDP（所以不要挂外部写网关），
 * 也可以写 3.0 本地库（如 recalc / form-invoice / aux-fill）——"谁接管"以本表为唯一来源。
 */
const ui = (ctx) => !!(ctx.body && ctx.body.trigger === 'ui');
const hasSources = (ctx) => !!(ctx.body && Array.isArray(ctx.body.sources) && ctx.body.sources.length);
const balanceMode = (ctx) => !!(ctx.body && ctx.body.mode === 'balance');
const recalcApply = (ctx) => !!(ctx.body && ctx.body.apply === true);

const OPS = [
  // ── 结转检查项勾选（写本地库，无条件接管；占位设计见 closing.js 头注释） ──
  {
    id: 'ops.closingState', method: 'POST', path: '/api/closing/state', kind: 'ops',
    target: 'wb', v3: false, desc: '结转检查项勾选（写库）',
    handler: (ctx) => require('../localwrite/closing').setState({ body: ctx.body, cfg: ctx.cfg }),
  },
  // ── 同步抓取 OA/易税/NCC（body.sources 非空数组才接管） ──
  {
    id: 'ops.syncDaily', method: 'POST', path: '/api/sync/daily', kind: 'ops',
    target: 'oa', v3: false, desc: '触发同步 OA/易税/NCC', gate: hasSources,
    handler: (ctx) => require('../localwrite/syncDaily').daily({ body: ctx.body, cfg: ctx.cfg }),
  },
  // ── 余额刷新（body.mode==='balance' 才接管；只读 NCC + 写本地库） ──
  {
    id: 'ops.financeRefresh', method: 'POST', path: '/api/finance/refresh', kind: 'ops',
    target: 'ncc', v3: false, desc: '拉 NCC 余额刷新看板', gate: balanceMode,
    handler: async (ctx) => {
      const out = await require('../localwrite/balance').refreshBalances({ body: ctx.body });
      if (!out || !out.ok) {
        throw Object.assign(new Error(`余额刷新未全部成功：${((out && out.failed) || []).join('；')}`), {
          code: 'BALANCE_REFRESH_FAILED', http: 502, extra: { detail: out },
        });
      }
      return out;
    },
  },
  {
    id: 'ops.compareRefreshBalance', method: 'POST', path: '/api/compare/refresh-balance', kind: 'ops',
    target: 'ncc', v3: false, desc: '拉 NCC 余额（子进程，写库）', gate: balanceMode,
    handler: async (ctx) => {
      const out = await require('../localwrite/balance').refreshBalances({ body: ctx.body });
      if (!out || !out.ok) {
        throw Object.assign(new Error(`余额刷新未全部成功：${((out && out.failed) || []).join('；')}`), {
          code: 'BALANCE_REFRESH_FAILED', http: 502, extra: { detail: out },
        });
      }
      return out;
    },
  },
  // ── 候选刷新（会起子进程抓 OA；body.trigger==='ui' 才接管） ──
  {
    id: 'ops.transferRefresh', method: 'POST', path: '/api/transfer/refresh', kind: 'ops',
    target: 'oa', v3: false, desc: '后台重建候选（抓 OA）', gate: ui,
    handler: (ctx) => require('../localwrite/candidates').transferRefresh({ body: ctx.body }),
  },
  {
    id: 'ops.reserveRefresh', method: 'POST', path: '/api/reserve/refresh', kind: 'ops',
    target: 'oa', v3: false, desc: '重建候选（抓 OA）', gate: ui,
    handler: (ctx) => require('../localwrite/candidates').reserveRefresh({ body: ctx.body }),
  },
  {
    id: 'ops.transferCommRefresh', method: 'POST', path: '/api/transfer/comm-refresh', kind: 'ops',
    target: 'oa', v3: true, desc: '抓「我的沟通→我参与」列表（默认近 1 个月）', gate: ui,
    handler: (ctx) => require('../localwrite/candidates').commRefresh({ body: ctx.body }),
  },
  // ── 状态重算落库（只有显式 apply:true 才接管；不传 docIds 由 recalc 抛 PARAM_INVALID） ──
  {
    id: 'ops.recalc', method: 'POST', path: '/api/v3/recalc', kind: 'ops',
    target: 'wb', v3: true, recalc: true, desc: '状态重算并保存', gate: recalcApply,
    handler: (ctx) => {
      const b = ctx.body || {};
      return require('../localwrite/sync').recalc({
        docIds: b.docIds || b.oaIds, apply: true, resolveExceptions: b.resolveExceptions,
      });
    },
  },
  // ── 本机运维：重借 NCC 会话（失败一律 HTTP 200 + ok:false，不是服务异常） ──
  {
    id: 'ops.nccSessionRefresh', method: 'POST', path: '/api/settings/ncc-session/refresh', kind: 'ops',
    target: 'ncc', v3: false, desc: '刷新 NCC 会话',
    handler: async (ctx) => {
      const ops = require('../ops');
      try {
        return await ops.handle(ctx.method, ctx.route.path, { params: ctx.params, query: ctx.query, body: ctx.body });
      } catch (e) {
        console.error(`[wb3 ops] ${ctx.method} ${ctx.route.path} 失败：`, e.stack || e.message);
        return { ok: false, ms: 0, log: `运维接口异常：${e.message}`, info: ops.sessionInfo() };
      }
    },
  },
  // ── 单据化批次执行 / 核对（真写 / 只读 OA；trigger==='ui' 才接管） ──
  {
    id: 'ops.transferDocsBatchRun', method: 'POST', path: '/api/transfer/docs/batch/:id/run', kind: 'ops',
    target: 'oa', v3: true, desc: '执行单据化批次：fill.js 暂存 OA 草稿（写 OA）', gate: ui,
    handler: (ctx) => require('../localwrite/transferDocBatch').runBatch({ params: ctx.params, body: ctx.body }),
  },
  {
    id: 'ops.transferDocsBatchVerify', method: 'POST', path: '/api/transfer/docs/batch/:id/verify', kind: 'ops',
    target: 'oa', v3: true, desc: '核对批次明细是否真在 OA 草稿箱（只读 OA，写本地核对结果）', gate: ui,
    handler: (ctx) => require('../localwrite/transferDocBatch').verifyBatch({ params: ctx.params, body: ctx.body }),
  },
  // ── 报销汇总「发起 / 预检 / 一键四类」（起子进程经 CDP 真点 OA 建单；trigger==='ui' 才接管） ──
  {
    id: 'ops.reimbStart', method: 'POST', path: '/api/reimb/start', kind: 'ops',
    target: 'oa', v3: false, desc: '发起汇总单（CDP 暂存 OA）', gate: ui,
    handler: (ctx) => require('../localwrite/reimb_summary').start(ctx.body),
  },
  {
    id: 'ops.reimbPrecheck', method: 'POST', path: '/api/reimb/precheck', kind: 'ops',
    target: 'oa', v3: false, desc: '一键四类预检（探 Chrome/OA）', gate: ui,
    handler: (ctx) => require('../localwrite/reimb_summary').bulkPrecheck(String((ctx.body || {}).dept || '').trim() || undefined),
  },
  {
    id: 'ops.reimbRunAll', method: 'POST', path: '/api/reimb/run-all', kind: 'ops',
    target: 'oa', v3: false, desc: '一键四类串行发起（写 OA）', gate: ui,
    handler: (ctx) => require('../localwrite/reimb_summary').startAll(ctx.body),
  },
  // ── 发票上传（易税 OCR + 建票 + 挂单据；trigger==='ui' 才接管） ──
  {
    id: 'ops.oaInvoiceUpload', method: 'POST', path: '/api/oa/docs/:oaId/invoice-upload', kind: 'ops',
    target: 'yishui', v3: false, desc: '上传发票（易税 OCR，写易税+库）', gate: ui,
    handler: (ctx) => require('../localwrite/invoice_upload').upload({ ...ctx.body, oaId: ctx.params.oaId }),
  },
  {
    id: 'ops.voucherInvoiceUpload', method: 'POST', path: '/api/vouchers/:id/invoice-upload', kind: 'ops',
    target: 'yishui', v3: false, desc: '无流程凭证上传发票（写易税）', gate: ui,
    handler: (ctx) => require('../localwrite/invoice_upload').uploadToVoucher({ ...ctx.body, voucherId: ctx.params.id }),
  },
  // ── 形式发票手工录入（写易税；trigger==='ui' 才接管） ──
  {
    id: 'ops.formInvoice', method: 'POST', path: '/api/settings/form-invoice', kind: 'ops',
    target: 'yishui', v3: false, desc: '手工录入形式发票（写易税）', gate: ui,
    handler: (ctx) => require('../localwrite/form_invoice').create({ params: ctx.params, query: ctx.query, body: ctx.body }),
  },
  // ── 补辅助档案（现查 NCC + 回写本地 ncc_ref；trigger==='ui' 才接管） ──
  {
    id: 'ops.auxFill', method: 'POST', path: '/api/settings/aux-fill', kind: 'ops',
    target: 'ncc', v3: true, desc: '补辅助档案：现查 NCC（人员/客商/项目）并回写本地档案缓存', gate: ui,
    handler: async (ctx) => {
      const aux = require('../localwrite/aux_lookup');
      const body = ctx.body || {};
      const opt = { apply: body.apply === true, operator: body.operator || 'web', book: body.book || null };
      if (body.draftId) return aux.fillDraft(body.draftId, opt);
      if (body.scan === true || !Array.isArray(body.names)) return aux.scanMissing(opt);
      return aux.fill({ names: body.names, book: opt.book, apply: opt.apply, operator: opt.operator });
    },
  },
  // ── 委托付款（GET 读本地 v3_entrust_*；POST 需 trigger==='ui' 才接管） ──
  {
    id: 'ops.entrustPlanDocs', method: 'GET', path: '/api/v3/entrust-plan/docs', kind: 'ops',
    v3: true, desc: '委托付款：按项目的资金计划单（含明细，读 v3_entrust_plan_doc/row）',
    handler: (ctx) => require('../localwrite/entrust').planDocs({
      book: ctx.query.book || ctx.query.project || null, month: ctx.query.month || null, includeAdjust: ctx.query.includeAdjust !== '0',
    }),
  },
  {
    id: 'ops.entrustPlanRows', method: 'GET', path: '/api/v3/entrust-plan/rows', kind: 'ops',
    v3: true, desc: '委托付款：资金计划待选行（读 v3_entrust_plan_row）',
    handler: (ctx) => require('../localwrite/entrust').rows({
      month: ctx.query.month || null, book: ctx.query.book || ctx.query.project || null, includeBlocked: ctx.query.includeBlocked === '1',
    }),
  },
  {
    id: 'ops.entrustPlanSource', method: 'GET', path: '/api/v3/entrust-plan/source', kind: 'ops',
    v3: true, desc: '委托付款：某张计划单原始明细（浮窗）',
    handler: (ctx) => require('../localwrite/entrust').planSource(ctx.query.planFdId),
  },
  {
    id: 'ops.entrustBatchDetail', method: 'GET', path: '/api/v3/entrust-pay/batch/:id', kind: 'ops',
    v3: true, desc: '委托付款：批次详情',
    handler: (ctx) => require('../localwrite/entrust').batchDetail({ params: ctx.params }),
  },
  {
    id: 'ops.entrustPlanRefresh', method: 'POST', path: '/api/v3/entrust-plan/refresh', kind: 'ops',
    target: 'oa', v3: true, desc: '刷新资金计划', gate: ui,
    handler: (ctx) => require('../localwrite/entrust').refreshPlans({ body: ctx.body }),
  },
  {
    id: 'ops.entrustBatchCreate', method: 'POST', path: '/api/v3/entrust-pay/batch', kind: 'ops',
    target: 'wb', v3: true, desc: '建委托付款批次（本地写 + 生成 fill 输入）', gate: ui,
    handler: (ctx) => require('../localwrite/entrust').createBatch({ body: ctx.body }),
  },
  {
    id: 'ops.entrustBatchRun', method: 'POST', path: '/api/v3/entrust-pay/batch/:id/run', kind: 'ops',
    target: 'oa', v3: true, desc: '执行批次：fill.js 暂存 OA 草稿（写 OA）', gate: ui,
    handler: (ctx) => require('../localwrite/entrust').runBatch({ params: ctx.params, body: ctx.body }),
  },
  {
    id: 'ops.entrustBatchVerify', method: 'POST', path: '/api/v3/entrust-pay/batch/:id/verify', kind: 'ops',
    target: 'oa', v3: true, desc: '批次核对', gate: ui,
    handler: (ctx) => require('../localwrite/entrust').verifyBatch({ params: ctx.params, body: ctx.body }),
  },
  {
    id: 'ops.entrustHistRefresh', method: 'POST', path: '/api/v3/entrust-hist/refresh', kind: 'ops',
    target: 'oa', v3: true, desc: '抓历史委托付款单（扣减已发起额度 + 客商开户行反查）', gate: ui,
    handler: (ctx) => require('../localwrite/entrust').refreshHistPays({ body: ctx.body }),
  },
  // ── 2026-12-20 阶段 0（A1/A3）──
  {
    id: 'ops.jobRetry', method: 'POST', path: '/api/jobs/:jobKey/retry', kind: 'ops',
    target: 'wb', v3: true, desc: '环境就绪后立即重试定时任务（重新起子进程跑一次，结果写回 job_run）', gate: ui,
    handler: (ctx) => require('../worker/jobRetry').retryJob(ctx.params.jobKey, ctx.cfg),
  },
  {
    id: 'ops.gatewayDanglingReadback', method: 'POST', path: '/api/v3/gateway/dangling/:id/readback', kind: 'ops',
    target: 'wb', v3: true, desc: '悬挂写入一键回读核实（易税查票状态 / NCC 查凭证 → 已写入或未写入）', gate: ui,
    handler: (ctx) => require('../gateway/dangling').readback(ctx.params.id),
  },
];

module.exports = OPS;
