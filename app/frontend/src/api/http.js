// API 请求层：统一带 x-wb3-token；兼容 2.1 信封 {ok,data} 与 3.0 裸对象；错误分类
//   不依赖 Vue，node 测试可注入 fetch / token

export const TOKEN_HEADER = 'x-wb3-token';

export class ApiError extends Error {
  /**
   * @param {'network'|'auth'|'readonly'|'forbidden'|'not_ready'|'server'|'bad'|'blocked_local'} kind
   */
  constructor(kind, status, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.code = extra.code || null;
    this.path = extra.path || null;
    this.method = extra.method || 'GET';
    this.blockers = extra.blockers || null;
    // 2026-12-14：分包「未归类」的科目选项随错误一起回来（后端 generate 的 needChoice），
    //   页面层据此弹选择框、带 subjectChoice 重发，不能只当一句错误提示。
    this.needChoice = extra.needChoice || null;
  }
}

let _token = null;
let _fetch = null;
let _avail = null;   // 已实现的 GET 接口（/api/meta/endpoints）；null = 未知，全部放行

/** 'GET /api/x/:id' 列表（按段比较，:name 匹配任一非空段）；未登记的 GET 不发请求，直接按“接口未就绪”处理 */
export function setAvailable(list) {
  if (!Array.isArray(list)) { _avail = null; return; }
  _avail = list.filter(s => typeof s === 'string' && s.startsWith('GET ')).map(s => s.slice(4).split('/'));
}
export function isAvailable(path) {
  if (!_avail) return true;
  const segs = String(path).split('?')[0].split('/');
  return _avail.some(p => p.length === segs.length && p.every((x, i) => (x.startsWith(':') ? segs[i] !== '' : x === segs[i])));
}

/** 从 <meta name="wb3-token"> 读 token（server 只对本机 Host 注入） */
export function readToken(doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || !d.querySelector) return '';
  const m = d.querySelector('meta[name="wb3-token"]');
  return (m && m.getAttribute('content')) || '';
}

export function configure({ token, fetchImpl } = {}) {
  if (token !== undefined) _token = token;
  if (fetchImpl !== undefined) _fetch = fetchImpl;
}

function tokenNow() {
  if (_token === null) _token = readToken();
  return _token || '';
}

export function buildQuery(q) {
  if (!q) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === null || v === undefined || v === '') continue;
    p.append(k, String(v));
  }
  const s = p.toString();
  return s ? '?' + s : '';
}

// P4 二次修订：服务端错误信息不含中文（如英文 not found）时按状态码给中文说明，界面不出英文错误
// 2026-12-03：403 兜底文案原来写"并行期只读"，这是旧状态遗留的措辞，和当前是否只读无关
// （403 也可能是别的权限原因），改成不预设原因的中性说法。
const STATUS_TEXT = { 400: '请求参数不正确', 401: '本机令牌无效或缺失', 403: '没有权限执行此操作', 404: '接口或数据不存在', 409: '数据冲突', 500: '服务内部错误', 502: '上游服务不可用', 503: '服务暂不可用' };
const zh = s => /[\u3400-\u9fff]/.test(String(s || ''));
function errorMessage(j, status) {
  let m = null;
  if (j && j.error) {
    if (typeof j.error === 'string') m = j.error;
    else if (j.error.message) m = j.error.message;
  }
  if (m && zh(m)) return m;
  return (STATUS_TEXT[status] || (status >= 500 ? '服务出错' : '请求失败')) + `（状态码 ${status}）`;
}

function kindOf(status, method) {
  if (status === 401) return 'auth';
  if (status === 403) return method === 'GET' ? 'forbidden' : 'readonly';
  if (status === 404) return 'not_ready';
  if (status >= 500) return 'server';
  return 'bad';
}

/**
 * @param {string} path  以 /api/ 开头
 * @param {{method?:string, query?:object, body?:any, signal?:AbortSignal}} [opt]
 */
export async function request(path, opt = {}) {
  const method = (opt.method || 'GET').toUpperCase();
  if (!/^\/api\//.test(path)) throw new ApiError('bad', 0, '只允许请求本服务的接口', { path, method });
  if (method === 'GET' && !isAvailable(path)) throw new ApiError('not_ready', 404, '功能暂不可用', { path, method });
  const url = path + buildQuery(opt.query);
  const headers = { [TOKEN_HEADER]: tokenNow(), accept: 'application/json' };
  const init = { method, headers, signal: opt.signal, credentials: 'same-origin', cache: 'no-store' };
  if (opt.body !== undefined && method !== 'GET') {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opt.body);
  }
  const f = _fetch || (typeof fetch !== 'undefined' ? fetch : null);
  if (!f) throw new ApiError('network', 0, '当前环境不支持网络请求', { path, method });
  let r;
  try {
    r = await f(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError('network', 0, '连接不上工作台服务，请确认服务已启动', { path, method });
  }
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (!r.ok || (j && j.ok === false)) {
    const info = (j && typeof j.error === 'object' && j.error) || {};
    throw new ApiError(r.ok ? 'bad' : kindOf(r.status, method), r.status, errorMessage(j, r.status), { code: info.code, blockers: info.blockers, needChoice: info.needChoice, path, method });
  }
  if (opt.raw) return j;   // 需要信封外字段时（如 /api/health 的 3.0 顶层字段）
  if (j && j.ok === true && Object.prototype.hasOwnProperty.call(j, 'data')) return j.data;
  return j;
}

export const get = (path, query, opt = {}) => request(path, { ...opt, method: 'GET', query });

/** 2026-12-03：二进制下载（xlsx/PDF）需要绕过 JSON 解析，这里只暴露鉴权头与查询串拼装，
 *  真正的 fetch 留在 endpoints.js（静态测试限定只有 api/*.js 可以调 fetch）。 */
export function authHeaders() {
  return { [TOKEN_HEADER]: tokenNow(), accept: '*/*' };
}
export const queryString = buildQuery;
