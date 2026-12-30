'use strict';
/**
 * 3.0 API 分发（P3）：与传输层无关的 dispatch，HTTP server 与测试/对比工具共用。
 * 响应外壳与 2.1 一致：成功 {ok:true,data}；失败 {ok:false,error:{code,message,...}}，HTTP 状态按 STATUS_OF。
 *
 * 2026-12-16 收口第三步：原来堆在本文件里按路径判断的十余个「专项接管」if 链（closing / sync.daily /
 * 余额刷新 / 候选刷新 / v3.recalc / ncc-session / transferDocsBatch / reimb 三条 / invoice-upload 两条 /
 * form-invoice / aux-fill / entrust 九条）全部迁入声明式动作注册表 backend/actions/ops.js；路由行由
 * routes.js 的 actions.route(id) 同源生成。本文件只剩五段固定顺序：
 *   ① ops 表命中且 gate 为真（专项接管；gate 为假不接管，继续往下）
 *   ② localwrite 通用分流（target==='wb' 的本地写）
 *   ③ p7 业务路由 → 外部写网关
 *   ④ 其余非 GET → writeDenied 403（dry-run 预览，绝不发外部请求）
 *   ⑤ GET 只读查询分发
 */
const { match, allowed } = require('./routes');
const fs = require('node:fs');
const pathn = require('node:path');
const gateway = require('../gateway/externalWrite');
const localwrite = require('../localwrite');
const p7 = require('../p7');// P7：业务路由 → 外部写网关（2026-12-02）
const actions = require('../actions');
const Q = require('../app/queries');
const { rt } = require('../app/queries/_runtime');

/** 错误码 → HTTP 状态（沿用 2.1 server.js STATUS_OF，另加 3.0 只读类） */
const STATUS_OF = {
  PARAM_INVALID: 400, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT_VERSION: 409, BLOCKED_BY_CHECK: 409, WRITE_SKIPPED: 409,
  DRAFT_INVALID: 409, DRAFT_LOCKED: 409, NCC_WRITE_FAILED: 502, SUBJECT_UNRESOLVED: 409, AUX_UNRESOLVED: 409, BOOK_NCC_UNCONFIGURED: 409,
  BOOK_UNKNOWN: 404, DATE_MISSING: 409, NOT_IMPLEMENTED: 501, OFFLINE_REQUIRED: 503, BAD_REQUEST: 400, ALREADY_ISSUED: 409, BAD_MONTH: 400,
  NOT_ISSUEABLE: 400, CONFIRM_MISMATCH: 400, BUSY: 409, DONE: 409, NO_TOOL: 404, AUTH_EXPIRED: 401, RATE_LIMITED: 429, EMPTY_UNEXPECTED: 502,
  SHRINK_SUSPECT: 502, PARSE_FAILED: 502, UPSTREAM_5XX: 502, BAD_INPUT: 400, BAD_PROJECT: 400, CANNOT_UPSERT: 409, YISHUI_UPLOAD_FAILED: 502,
  INVOICE_BOOK_CONFLICT: 409, IMAGE_FAILED: 502, YISHUI_MANUAL_FAILED: 502, YISHUI_LOOKUP_FAILED: 502, NCC_QUERY_FAILED: 502, NCC_NO_RESULT: 502, COST_TYPE_UNMAPPED: 409, VOUCHER_VANISHED: 409,
  OA_SUMMARY_FAILED: 502, OA_SUMMARY_TIMEOUT: 504, REIMB_JOB_RUNNING: 409, REIMB_JOB_NOT_FOUND: 404, OA_TODO_NO_CDP: 409, OA_TODO_NO_TAB: 409,
  OA_TODO_SESSION: 409, AUX_SESSION_STALE: 409, AUX_NO_EXACT: 409, AUX_REQUIRED: 409, AUX_NOT_FOUND: 409, SUBJECT_CHOICE_INVALID: 400,
  SUBJECT_CHOICE_REQUIRED: 409, INTERNAL: 500,
  READ_ONLY: 403, EXTERNAL_DENIED: 403, DOC_NOT_FOUND: 404,
  // 2026-12-03 P8 同步抓取新增
  FOREIGN_ENTITY: 403, SYNC_FAILED: 502,
  // 2026-12-03 P10 余额刷新新增
  NCC_SESSION: 503, BALANCE_SCRIPT_MISSING: 500, BALANCE_REFRESH_FAILED: 502,
};

const ok = (data, status = 200) => ({ status, body: { ok: true, data } });
const fail = (status, code, message, extra) => ({ status, body: { ok: false, error: Object.assign({ code, message }, extra || {}) } });

function writeDenied(route, method, pathname, params, query, body) {
  const cfg = rt().cfg;
  const req = { target: route.spec.target, action: `${method} ${route.path}`, objectType: 'http', objectId: pathname, payload: { params, query } };
  let gw;
  try {
    gw = route.spec.target === 'wb' ? gateway.submitLocal(cfg, req) : gateway.submit(cfg, req);
  } catch (e) {
    gw = { ok: false, dryRun: false, reason: e.message, request_hash: gateway.hashRequest(req.target, req.action, req.payload) };
  }
  const extra = { target: route.spec.target, route: `${method} ${route.path}`, dryRun: !!gw.dryRun, requestHash: gw.request_hash, reason: gw.reason };
  if (route.spec.recalc) {
    try { extra.preview = Q.recalcPreview(body || {}); } catch (e) { extra.previewError = e.message; }
  }
  // 2026-12-17：去掉"3.0 未接入/原 2.1 能力尚未移植"这种开发术语——这些动作大多已原生实现，
  // 走到这里只是请求没带页面操作标记（防测试循环/误调触发真实外部写）。文案如实说"没写入 + 怎么发起"。
  return fail(403, 'FORBIDDEN', `本次没有执行任何写入：${route.spec.desc} 需要从工作台页面上的对应按钮发起。`, extra);
}

/**
 * @param {{method:string, pathname:string, query?:object, body?:object}} req
 * @returns {Promise<{status:number, body?:object, binary?:{buffer:Buffer, headers:object}}>}
 */
async function dispatch({ method, pathname, query = {}, body = {} }) {
  const m = String(method || 'GET').toUpperCase();
  const pth = String(pathname || '/').replace(/\/+$/, '') || '/';
  const hit = match(m, pth);
  if (!hit) {
    const al = allowed(pth);
    if (al.length) return fail(405, 'PARAM_INVALID', `方法不允许，可用：${al.join(',')}`);
    return fail(404, 'NOT_FOUND', `无此接口：${m} ${pth}`);
  }
  const { route, params } = hit;

  // ① 声明式 ops 表：专项接管统一查表（定义见 backend/actions/ops.js）。
  //    gate 为假（如测试循环不带 trigger:'ui' / mode:'balance' / apply:true / sources 为空）→ 不接管，
  //    继续落到 ②③④，最终 writeDenied(403)：保证「跑一次测试」绝不触发真实外部抓取或建单。
  const op = actions.matchOps(m, route.path);
  if (op) {
    const ctx = { method: m, route, params, query, body, cfg: rt().cfg };
    if (!op.gate || op.gate(ctx)) {
      try {
        const out = await op.handler(ctx);
        return ok(out);
      } catch (e) {
        const code = e.code && STATUS_OF[e.code] ? e.code : 'INTERNAL';
        const status = e.http || STATUS_OF[code] || 500;
        if (status >= 500) console.error(`[wb3 ${op.id}] ${m} ${pth} 失败：`, e.stack || e.message);
        const extra = e.extra || (e.blockers ? { blockers: e.blockers } : (e.conflicts ? { conflicts: e.conflicts } : undefined));
        return fail(status, code, e.message || '未预期错误', extra);
      }
    }
  }

  // ② 本地写通用分流：target==='wb' 且命中 localwrite.TABLE（53 条动作由 backend/actions 同源生成处理行）。
  if (m !== 'GET' && route.spec.target === 'wb' && localwrite.has(m, route.path)) {
    try {
      const out = await localwrite.handle(m, route.path, { params, query, body });
      // 2026-12-07 P4：本地写可以交出文件（票面 PDF）。path 由后端自己定，前端不传路径，
      // 读入内存后立即删临时文件（2.1 口径：这类文件导出一次、打完就丢，不落长期目录）。
      if (out && out.__file) {
        const f = out.__file;
        const buf = fs.readFileSync(f.path);
        try { fs.unlinkSync(f.path); } catch (e) { /* 删不掉不影响本次下载 */ }
        const name = f.fileName || pathn.basename(f.path);
        return { status: 200, binary: { buffer: buf, headers: {
          'Content-Type': f.contentType || 'application/octet-stream',
          'Content-Length': buf.length,
          'Content-Disposition': `attachment; filename="export${pathn.extname(name) || ''}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          'Cache-Control': 'no-store' } } };
      }
      return ok(out);
    } catch (e) {
      const code = e.code && STATUS_OF[e.code] ? e.code : 'INTERNAL';
      const status = STATUS_OF[code] || 500;
      if (status >= 500) console.error(`[wb3 localwrite] ${m} ${pth} 失败：`, e.stack || e.message);
      // 2026-12-14：needChoice（分包「未归类」的成本科目选项）必须原样回给前端，
      //   否则前端拿到「请先选择成本科目」却没有可选项，用户无从下手。
      return fail(status, code, e.message || '未预期错误', (e.blockers || e.needChoice)
        ? { blockers: e.blockers, needChoice: e.needChoice || null } : undefined);
    }
  }

  // ③ 2026-12-02 P7：业务路由 → 外部写网关（读取类走适配器读接口，写入一律经 gateway/catalog 的动作）。
  // 必须先于 writeDenied，且在 localwrite 之后（两张表无重叠路径）；未登记路径仍原样 403。
  if (m !== 'GET' && p7.has(m, route.path)) {
    try {
      const out = await p7.handle(m, route.path, { params, query, body, cfg: rt().cfg });
      return ok(out);
    } catch (e) {
      const code = e.code && STATUS_OF[e.code] ? e.code : 'INTERNAL';
      const status = STATUS_OF[code] || 500;
      if (status >= 500) console.error(`[wb3 p7] ${m} ${pth} 失败：`, e.stack || e.message);
      return fail(status, code, e.message || '未预期错误', e.blockers ? { blockers: e.blockers } : undefined);
    }
  }

  // ④ 其余非 GET：一律经网关拒绝（403 + 清晰原因；dry-run 预览，不真正写）
  if (m !== 'GET') return writeDenied(route, m, pth, params, query, body);

  // ⑤ GET 只读查询
  try {
    const out = await route.spec.h({ query, params, cfg: rt().cfg });
    if (out && out.__xlsx) {
      const x = out.__xlsx;
      return { status: 200, binary: { buffer: x.buffer, headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Length': x.buffer.length,
        'Content-Disposition': `attachment; filename="${x.asciiName}"; filename*=UTF-8''${encodeURIComponent(x.fileName)}`, 'Cache-Control': 'no-store' } } };
    }
    // 2026-12-20 阶段 5：纯文本只读接口（如口径说明 Markdown）直接下发，不套 JSON 信封。
    if (out && typeof out.__text === 'string') {
      const buf = Buffer.from(out.__text, 'utf8');
      const asciiName = out.asciiName || 'export.txt';
      const fileName = out.fileName || asciiName;
      return { status: 200, binary: { buffer: buf, headers: {
        'Content-Type': (out.contentType || 'text/plain') + '; charset=utf-8', 'Content-Length': buf.length,
        'Content-Disposition': `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`, 'Cache-Control': 'no-store' } } };
    }
    return ok(out);
  } catch (e) {
    const code = e.code && STATUS_OF[e.code] ? e.code : 'INTERNAL';
    const status = STATUS_OF[code] || 500;
    if (status >= 500) console.error(`[wb3 api] ${m} ${pth} 失败：`, e.stack || e.message);
    return fail(status, code, e.message || '未预期错误', e.blockers ? { blockers: e.blockers } : undefined);
  }
}

module.exports = { dispatch, STATUS_OF };
