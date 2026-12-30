// NCC 只读查询模块（工作台与 MCP 共用）
// 复用已验证的 AES 加密客户端 ncc_api/client.js（会话借取 + 签名），不重写协议
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { auxOfList, auxOf } = require("./ncc_aux.js");
const pkMap = require("./lib/pk.cjs");   // P0-4：凭证身份（pk）优先，号仅做展示/兜底

/**
 * ncc_api 目录解析（2026-12-10 修既有缺陷）
 *
 * 原写法是相对串 "../../../vendor/skills/ncc-voucher-entry/ncc_api"：
 *   - client() 走 require，按**模块目录**解析 → app/vendor/...（能用）；
 *   - sessionInfo() 走 fs.readFileSync，按 **cwd** 解析 → 指向不存在的路径，恒返回 null。
 * 更要命的是它与 ops/ncc-session.js#resolveApiDir（用户目录优先）指向**两个不同的会话文件**：
 * 工作台「刷新 NCC 会话」刷的是 ~/.workbuddy/skills/... 那份，而本模块读 app/vendor 那份，
 * 结果按钮刷成功、refresh-lines 仍然 401（2026-12-10 实测：vendor 那份停留在 12-07）。
 * 现在统一为「env > 用户目录 > vendor 兜底」且**绝对路径**，与 ops 同口径，两处共用一个会话文件。
 * 两处 client.js / config.json 已核对完全相同（md5 一致），切换不改变协议行为。
 */
const API_DIR = require("../../lib/selfpaths").nccApiDir(process.env.NCC_API_DIR);
const BOOKS_FILE = path.join(__dirname, "data", "books.json");
const VQUERY_PATH = "/nccloud/gl/voucher/voucherQuery.do";

function client() {
  return require(path.join(API_DIR, "client.js")); // 惰性加载：让 require 失败可捕获
}

function books() {
  try { return JSON.parse(fs.readFileSync(BOOKS_FILE, "utf-8")).books.filter(b => !b.archived); }
  catch (e) { return []; }
}
function resolveBook(arg) {
  const list = books();
  if (!arg) {
    const { defaultSnapshotBook } = require("../../domain/rules/bookScope");
    return defaultSnapshotBook(require("../../app/config").load().books, list);
  }
  const hit = list.find(b => b.key === arg || b.label === arg || b.pk === arg);
  if (!hit) throw new Error(`未知账簿: ${arg}（可用: ${list.map(b => b.key).join("/")}）`);
  return hit;
}
function voucherTypePk(book) {
  // 凭证类型 PK 按账簿维护；仅松岭有实测值，其余留空由 NCC 取默认
  const c = client();
  if (book && book.key === "proj_a" && c.CFG && c.CFG.vouchertype) return c.CFG.vouchertype.value;
  return null;
}
function sessionInfo() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(API_DIR, "ncc_session.json"), "utf-8"));
    return { ts: s.ts, ageMin: Math.round((Date.now() - s.ts) / 60000), tab: s.tab,
             fresh: (Date.now() - s.ts) < 3600 * 1000 };
  } catch (e) { return null; }
}
function refreshSession() {
  // 带主账簿 PK 验证：多账套登录时自动挑到有权限的那个标签页/会话
  const pk = (books()[0] || {}).pk || "";
  const r = spawnSync(process.execPath, [path.join(API_DIR, "session.js"), ...(pk ? ["--pk", pk] : [])],
    { encoding: "utf-8", timeout: 120000 });
  if (r.status !== 0)
    throw new Error("会话刷新失败：" + (r.stderr || r.stdout || "").slice(-500));
  try { client().loadSession(true); } catch (e) {}
  return sessionInfo();
}

// 判定「这一条错误是会话/服务端问题，而不是业务问题」
const isSessionErr = (r) => !!(r && r.__err &&
  /解密失败|decrypt|非加密响应|响应为空|HTTP\s*500|会话|登录/i.test(String(r.__err)));

let _lastSessionRefresh = 0;   // 会话重借节流：失败时别每条请求都去拉一次 CDP

// 统一发 NCC 请求：会话失效时 ①先重载磁盘会话 ②再从调试 Chrome 重新借一次会话，各重试一遍
async function postNcc(url, busi, opts) {
  const c = client();
  let r = await c.post(url, busi, opts);
  if (!isSessionErr(r)) return r;

  try { c.loadSession(true); } catch (e) {}
  r = await c.post(url, busi, opts);
  if (!isSessionErr(r)) return r;

  // 磁盘上那份会话本身就是过期的（Chrome 里登录掉了/换了单位），只能重新借
  if (Date.now() - _lastSessionRefresh > 60000) {
    _lastSessionRefresh = Date.now();
    try { refreshSession(); } catch (e) { /* 借不到就把原始错误报上去 */ }
    r = await c.post(url, busi, opts);
  }
  return r;
}

/**
 * 报错文案（2026-11-05 改）：
 *   根因是"会话过期/NCC 服务端报错"，以前却显示「解密失败: unexpected end of file」，
 *   看着像算法或密钥坏了。现在带上 HTTP 状态 + 明确处置步骤。
 */
const nccErr = (r) => {
  const st = r.status ? "（HTTP " + r.status + "）" : "";
  const ss = r.html || (r.status && r.status >= 500) || /非加密响应|响应为空/.test(String(r.__err || ""));
  const hint = ss
    ? "：NCC 返回的是错误页而不是业务数据，绝大多数是会话过期（Chrome 里的 NCC 登录失效）"
      + "或登录单位被切换。已自动重借会话重试过；仍失败请依次确认："
      + "① Chrome 里 NCC 仍处于登录状态；② 当前登录单位是原单位（示例建工集团/示例建工）；"
      + "③ 工作台顶栏「同步数据」里点「刷新 NCC 会话」后再试。"
    : "（已自动重载会话重试；仍失败请在 Chrome 确认 NCC 已登录后刷新会话）";
  return new Error("接口错误: " + r.__err + st + hint);
};
// 业务错误翻译：登录单位切换是最常见原因（切到别的公司后账簿不在权限范围）
const bizErr = (r) => {
  const m = (r.error && r.error.message) || String(r.__err || "未知错误");
  if (/没有权限的核算账簿|查询不到核算账簿/.test(m))
    return new Error(m + "（NCC 当前登录单位很可能已切换——首页右上角会显示当前单位名；请切回原单位（如示例建工集团/示例建工）后重试）");
  return new Error("业务错误: " + String(m).slice(0, 300));
};

async function queryVouchers({ start, end, book, pageSize = 500 } = {}) {
  const b = resolveBook(book);
  const busi = {
    assvos: [],
    pk_accountingbook: [b.pk],
    prepareddate_start: (start || "2026-01-01") + " 00:00:00",
    prepareddate_end: (end || "2026-12-31") + " 23:59:59",
    voucherState: "0",
    pageInfo: { pageIndex: 0, pageSize },
  };
  const vt = voucherTypePk(b);
  if (vt) busi.pk_vouchertype = [vt];
  const r = await postNcc(VQUERY_PATH, busi, { busiaction: "凭证查询" });
  if (r.__err) throw nccErr(r);
  if (r.error) throw bizErr(r);
  const rows = (r.data && r.data.gl_voucher && r.data.gl_voucher.rows) || [];
  const seen = new Set(), out = [];
  for (const row of rows) {
    const v = row.values || {};
    const pk = v.pk_voucher && v.pk_voucher.value;
    if (!pk || seen.has(pk)) continue;
    seen.add(pk);
    out.push({
      pk_voucher: pk,
      period: v.period && v.period.value,
      num: v.num && v.num.value,
      totaldebit: v.totaldebit && v.totaldebit.value,
      explanation: v.explanation && v.explanation.value,
      prepareddate: v.prepareddate && v.prepareddate.value,
    });
  }
  return { book: b.label, key: b.key, pk: b.pk, count: out.length, vouchers: out };
}

// 分录行解析（不依赖固定下标——金额位置会漂移：借方[4]、贷方[30]）
// 方向稳定在 [52]：D=借方 C=贷方；金额取首个 ["450.00","450.00",false,"2"] 形字段
function extractLine(l) {
  // 方向：扫描 "D"/"C" 单字符字段（NCC 卡片布局会漂移，不写死下标；曾从 [52] 漂到 [51]）
  let dir = "";
  for (const x of l) {
    if (Array.isArray(x) && (x[0] === "D" || x[0] === "C")) { dir = x[0] === "D" ? "借" : "贷"; break; }
  }
  // 金额：优先结构化字段 localdebitamount / localcreditamount（带 scale，红字负数也能取到）
  // 修复 2026-10-26：原正则 ^[\d,]+\.\d{1,2}$ 不接受负号，-600.00 被跳过 → 顺序扫到固定列 [56]="1.00"，
  // 导致 09期62号「合同履约成本\食堂费用 -600」显示成 1.00（明细借方合计 62873 ≠ totaldebit 62872）
  let amount = "", dictSeen = false;
  for (const x of l) {
    const o = Array.isArray(x) && x[0];
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const dv = o.localdebitamount, cv = o.localcreditamount;
    if (!dv && !cv) continue;
    dictSeen = true;
    const sd = dv ? Number(dv.value || 0) : 0;
    const sc = cv ? Number(cv.value || 0) : 0;
    const v = sd || sc;
    if (!v) continue;
    const scale = Number((sd ? dv.scale : cv.scale)) || 2;
    amount = v.toFixed(scale);
    if (!dir) dir = sd ? "借" : "贷";
    break;
  }
  if (!amount && !dictSeen) {
    // 回退：无结构化字段时扫描 "1,234.56" / "-1,234.56" 数字串对（允许负号）
    for (const x of l) {
      if (Array.isArray(x) && typeof x[0] === "string" && /^-?[\d,]+\.\d{1,2}$/.test(x[0]) && x[0] === x[1] && Number(x[0].replace(/,/g, "")) !== 0) { amount = x[0]; break; }
    }
  }
  // 科目编码：扫描 4-10 位数字串（排除年份；如 5501070401）
  let code = "";
  for (const x of l) {
    if (Array.isArray(x) && typeof x[0] === "string" && /^\d{4,10}$/.test(x[0]) && !/^(19|20)\d{2}$/.test(x[0])) { code = x[0]; break; }
  }
  // 科目名：优先 [pk, 名称] 对，再扫含 \ 的字符串
  let subject = "";
  for (const x of l) {
    if (Array.isArray(x) && typeof x[1] === "string" && /\\/.test(x[1]) && !/【/.test(x[1])) { subject = x[1]; break; }
  }
  if (!subject) {
    for (const x of l) {
      const s = typeof x === "string" ? x : "";
      if (s && /\\/.test(s) && !/【/.test(s)) { subject = s; break; }
    }
  }
  if ((!amount || !dir) && process.env.WB_DBG) {
    try {
      fs.appendFileSync(path.join(__dirname, "data", ".dbg_lines.json"), JSON.stringify(l) + "\n");
    } catch (e) {}
  }
  let summary = (l[6] && l[6][0]) || "";
  if (!summary) {
    for (const x of l) {
      const s = typeof x === "string" ? x : (Array.isArray(x) && typeof x[0] === "string" ? x[0] : "");
      if (s && s.length > 3 && !/【/.test(s) && !/^\d/.test(s)) { summary = s; break; }
    }
  }
  return { dir, subject, summary, amount, code, auxList: auxOfList(l) };
}

async function voucherCards({ year, period, numStart, numEnd, book } = {}) {
  const b = resolveBook(book);
  const p = String(period || "09").padStart(2, "0");
  const busi = {
    pk_accountingbook: [b.pk],
    year_start: Number(year || 2026), year_end: Number(year || 2026),
    period_start: p, period_end: p,
    pageType: "card",
    num_start: numStart != null ? Number(numStart) : undefined,
    num_end: numEnd != null ? Number(numEnd) : undefined,
    voucherState: "0",
    pageInfo: { pageIndex: 0, pageSize: 200 },
  };
  const vt = voucherTypePk(b);
  if (vt) busi.pk_vouchertype = [vt];
  const r = await postNcc(VQUERY_PATH, busi, { busiaction: "凭证查询" });
  if (r.__err) throw nccErr(r);
  const vs = r.data && r.data.voucher ? [r.data.voucher] : (r.data && r.data.list) || [];
  const out = vs.map(v => {
    const head = v.head || {};
    const date = (head.prepareddate && head.prepareddate.value || "").slice(0, 10);
    const lines = (v.details || []).map(l => {
      const x = extractLine(l);
      return {
        dir: x.dir, subject: x.subject, summary: x.summary, code: x.code || "",
        debit: x.dir === "借" ? x.amount : "", credit: x.dir === "贷" ? x.amount : "",
        auxList: x.auxList, date,
      };
    });
    return {
      pk: (head.pk_voucher && head.pk_voucher.value) || "",
      period: head.period && head.period.value, num: head.num && head.num.value,
      totaldebit: head.totaldebit && head.totaldebit.value, date,
      explanation: head.explanation && head.explanation.value,
      lines,
    };
  });
  return { book: b.label, key: b.key, year, period: p, count: out.length, vouchers: out };
}

// 批量取凭证的辅助核算与首行科目（列表接口不带明细，按凭证号逐张取卡片）
// 缓存：内存 + 落盘 data/ncc_aux_cache.json（跨重启复用，全量补取不再重复拉卡片）
const AUX_CACHE_FILE = path.join(__dirname, "data", "ncc_aux_cache.json");
let AUX_DISK = null;
function auxDisk() {
  if (AUX_DISK) return AUX_DISK;
  try { AUX_DISK = JSON.parse(fs.readFileSync(AUX_CACHE_FILE, "utf-8")); } catch (e) { AUX_DISK = {}; }
  return AUX_DISK;
}
function auxSave() {
  try { fs.writeFileSync(AUX_CACHE_FILE, JSON.stringify(AUX_DISK || {}), "utf-8"); } catch (e) {}
}
const AUX_CACHE = {};
async function voucherAux({ book, items } = {}) {
  const b = resolveBook(book);
  const list = (items || []).filter(it => it && it.period != null && it.num != null);
  const out = {};
  const todo = [];
  const disk = auxDisk();
  for (const it of list) {
    const p = String(it.period).padStart(2, "0");
    const hit = pkMap.resolve(b.key, it.year || new Date().getFullYear(), p, it.num);
    it._pk = hit ? hit.pk : "";
    it._legacyKey = `${b.key}|${it.period}-${it.num}`;
    it._key = it._pk ? `${b.key}|pk:${it._pk}` : it._legacyKey;
    if (AUX_CACHE[it._key] == null && disk[it._key]) AUX_CACHE[it._key] = disk[it._key];
    // 旧键（账簿|期-号）迁移：只在能确定 pk 时复用，避免串号
    if (AUX_CACHE[it._key] == null && it._pk && disk[it._legacyKey]) {
      AUX_CACHE[it._key] = disk[it._legacyKey];
      if (disk[it._key] == null) disk[it._key] = disk[it._legacyKey];   // 惰性迁移落盘
    }
    if (AUX_CACHE[it._key] != null) out[`${it.period}-${it.num}`] = AUX_CACHE[it._key];
    else todo.push(it);
  }
  const vt = voucherTypePk(b);
  const worker = async (it) => {
    const p = String(it.period).padStart(2, "0");
    const busi = {
      pk_accountingbook: [b.pk],
      year_start: Number(it.year || 2026), year_end: Number(it.year || 2026),
      period_start: p, period_end: p,
      pageType: "card", num_start: Number(it.num), num_end: Number(it.num),
      voucherState: "0", pageInfo: { pageIndex: 0, pageSize: 5 },
    };
    if (vt) busi.pk_vouchertype = [vt];
    const r = await postNcc(VQUERY_PATH, busi, { busiaction: "凭证查询" });
    let aux = "", subject = "";
    let livePk = it._pk || "";
    if (!r.__err) {
      const v = r.data && r.data.voucher;
      if (v) {
        if (v.head && v.head.pk_voucher && v.head.pk_voucher.value) livePk = v.head.pk_voucher.value;
        // 辅助核算只显示分录第一行（第一行为空则取首个非空），不拼接多行
        for (const l of (v.details || [])) {
          const a = auxOf(l);
          if (a) { aux = a; break; }
        }
        // 首行会计科目（完整路径，如 应付账款\其他费用\付款额）
        for (const l of (v.details || [])) {
          const x = extractLine(l);
          if (x.subject) { subject = String(x.subject); break; }
        }
      }
    }
    const val = { aux, subject };
    const key = livePk ? `${b.key}|pk:${livePk}` : it._key;
    AUX_CACHE[key] = val;
    if (aux || subject) {
      disk[key] = val;
      if (it._legacyKey && it._legacyKey !== key) disk[it._legacyKey] = val;   // 兼容旧读者
    }
    out[`${it.period}-${it.num}`] = val;
  };
  const pool = Array.from({ length: Math.min(6, todo.length) }, async () => {
    while (todo.length) await worker(todo.shift());
  });
  await Promise.all(pool);
  auxSave();
  return out;
}

module.exports = { books, resolveBook, sessionInfo, refreshSession, queryVouchers, voucherCards, voucherAux, API_DIR };
