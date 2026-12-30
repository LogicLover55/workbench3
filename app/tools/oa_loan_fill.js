'use strict';
/**
 * oa_loan_fill.js — 借款发起「借款凭单（易税）」OA 填表脚本（只暂存，不提交）
 *
 * 调用方：backend/localwrite/oa_loan.js#apply 生成输入 JSON 后 spawn：
 *   node tools/oa_loan_fill.js <输入 JSON> [--dry]
 * 输入 JSON：{ id, templateId, addUrl, signFdAttId, resultFile, fieldIds, fields, meta }
 * 输出：写 resultFile（{ id, status:'saved'|'failed', fdId, docNo, error, ... }），stdout 打日志。
 *   --dry：只填表 + 回读校验，不点暂存、不写 resultFile（人工核对用）。
 *
 * 链路（沿用 tools/oa_receipt_fill.js 已验证的 CDP 方案）：
 *   9222 新开标签页 → 打开 OA 新增页 → 等表单渲染（含收款信息子表默认 1 行）
 *   → 填字段（机关/项目点 fs-option；地址写 .id/.name 隐藏域；借款用途给 select2 注入选项并触发 change；
 *     收款人/实际收款人写隐藏域与 selectedDatas；小写与收款金额写值并触发 __xformDispatch 让 OA 联动算出
 *     大写 / 可冲账金额 / 收款金额合计）→ 回读校验（不过就不暂存）
 *   → 暂存四件套（Com_GetEventObject 兜底 + preOldSubmit + isSubmit=false + _saveDoc）
 *   → 轮询 URL 的 fdId 与编号 fdNumber → 写结果文件 → 关掉本脚本开的标签页。
 *
 * 铁律：只点「暂存」进 OA 草稿箱，绝不点提交/发送。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const CDP_PORT = Number(process.env.WB_OA_CDP_PORT || 9222);
const WAIT_PAGE_MS = 45000;      // 等新增页表单渲染上限
const WAIT_SAVE_MS = 20000;      // 单次暂存后等 fdId 上限
const SAVE_ATTEMPTS = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (v) => JSON.stringify(v == null ? '' : String(v));
function ts() { const d = new Date(); return d.toTimeString().slice(0, 8); }
function log(...a) { console.log(`[${ts()}]`, ...a); }

function httpJson(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: CDP_PORT, path: p, method }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error(`CDP ${method} ${p} 返回非 JSON：${d.slice(0, 80)}`)); } });
    });
    req.on('error', (e) => reject(new Error(`连不上 Chrome 调试端口 ${CDP_PORT}：${e.message}`)));
    req.setTimeout(15000, () => req.destroy(new Error('CDP 请求超时')));
    req.end();
  });
}

/** 新开标签页并连上它（PUT /json/new；老版本 Chrome 不支持 PUT 时退回 GET） */
async function openTab(url) {
  let t = null;
  try { t = await httpJson('PUT', '/json/new?about:blank'); }
  catch (e1) {
    try { t = await httpJson('GET', '/json/new?about:blank'); } catch (e2) { throw new Error(`无法新开标签页：${e2.message}`); }
  }
  if (!t || !t.webSocketDebuggerUrl) throw new Error('新开标签页失败：未返回 webSocketDebuggerUrl');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WebSocket 连接失败')); });
  let seq = 0; const pend = new Map(); const dialogs = [];
  ws.onmessage = (evm) => {
    let m; try { m = JSON.parse(evm.data); } catch (e) { return; }
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error).slice(0, 200))) : p.res(m.result);
    }
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push({ type: m.params.type, msg: (m.params.message || '').slice(0, 160) });
      try { ws.send(JSON.stringify({ id: 99900 + dialogs.length, method: 'Page.handleJavaScriptDialog', params: { accept: true } })); } catch (e) { /* ignore */ }
    }
  };
  const send = (method, params) => new Promise((res, rej) => {
    const id = ++seq; pend.set(id, { res, rej });
    try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { pend.delete(id); rej(e); }
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, timeout: 60000 });
    if (r && r.exceptionDetails) return { __exc: JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails).slice(0, 300) };
    try { return JSON.parse(r.result.value); } catch (e) { return { __raw: String(r.result && r.result.value).slice(0, 300) }; }
  };
  const close = () => {
    try { ws.close(); } catch (e) { /* ignore */ }
    return httpJson('GET', `/json/close/${t.id}`).catch(() => null);
  };
  const detach = () => { try { ws.close(); } catch (e) { /* ignore */ } };
  await send('Page.enable');
  await send('Runtime.enable');
  if (url) await send('Page.navigate', { url });
  return { id: t.id, send, ev, dialogs, close, detach };
}

/** 页面脚本公共片段：按 fd 名取控件 + 赋值 + 触发事件 */
const JS_HELPERS = `
  function el(n){ return document.querySelector("[name='extendDataFormInfo.value(" + n + ")']"); }
  function val(n){ var e = el(n); return e ? e.value : null; }
  function setv(n, v, key){
    var e = el(n);
    if (!e) { out.log.push("miss:" + key); return false; }
    e.value = v; return true;
  }
  function fire(n){
    var e = el(n); if (!e) return false;
    try { e.dispatchEvent(new Event("input", { bubbles: true })); } catch (x) {}
    try { e.dispatchEvent(new Event("change", { bubbles: true })); } catch (x) {}
    try { e.dispatchEvent(new Event("blur", { bubbles: true })); } catch (x) {}
    try { if (typeof __xformDispatch === "function") __xformDispatch(e.value, e); } catch (x) {}
    return true;
  }
`;

/**
 * 填表：按输入 JSON 的 fieldIds/fields 写值。
 * - 机关/项目（jk）：点自定义下拉选项（失败则退回直接写值 + fire）
 * - 公司名称/所属部门/财务组织：写 .id/.name 隐藏域
 * - 借款用途：给 select2 对应的 <select> 注入选项（保留原选项），触发 jQuery change + __xformDispatch
 * - 收款人/实际收款人：写 _text / 主值 / selectedDatas 等隐藏域，并更新显示层文字；
 *   收款人另补写带出字段 银行卡号(fd_skxxyhkh) / 收款银行名称(fd_skxxskyhmc)（OA 选人时靠 outputparams 自动带出）
 * - 收款类型：值固定在原 select 选项内，直接写值
 * - 金额：先写小写（借款金额）和子表收款金额，触发 __xformDispatch 让 OA 联动算出大写/可冲账/合计
 */
function buildFillExpr(payload) {
  const F = payload.fieldIds || {};
  const V = payload.fields || {};
  const get = (k) => (F[k] ? esc(V[k] == null ? '' : V[k]) : '""');
  const fd = (k) => (F[k] ? esc(F[k]) : '""');
  return `(async function(){
  var out = { log: [] };
  var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
  var F = ${JSON.stringify(F)};
  var V = ${JSON.stringify(V)};
  function F_ID(k){ return F[k] || ''; }
  function V_OF(k){ var z = V[k]; return z == null ? '' : String(z); }
  ${JS_HELPERS}

  // 1) 机关/项目：自定义下拉，点选项（先展开）
  if (${F.jk ? 'true' : 'false'}) {
    var jkFd = ${fd('jk')}, jkWant = ${get('jk')};
    var flag = document.querySelector("[flagid='" + jkFd + "']");
    var opt = flag ? flag.querySelector(".fs-option[data-value='" + jkWant + "']") : null;
    if (opt) {
      var lab = flag.querySelector('.fs-label-wrap'); if (lab) { try { lab.click(); } catch (x) {} }
      await sleep(150);
      opt.click();
      await sleep(200);
    }
    if (val(jkFd) !== jkWant) { setv(jkFd, jkWant, 'jk'); fire(jkFd); out.log.push('jk-fallback'); }
    if (val(jkFd) !== jkWant) out.log.push('jk-not-set');
  }

  // 2) 公司名称 / 所属部门 / 财务组织：写 .id / .name 隐藏域并触发联动
  var ADDRS = [
    ['companyId', 'companyName'],
    ['deptId', 'deptName'],
    ['orgId', 'orgName']
  ];
  for (var i = 0; i < ADDRS.length; i++) {
    var idK = ADDRS[i][0], nmK = ADDRS[i][1];
    var idFd = F_ID(idK), nmFd = F_ID(nmK);
    if (idFd) setv(idFd, V_OF(idK), idK);
    if (nmFd) { setv(nmFd, V_OF(nmK), nmK); fire(nmFd); }
  }

  // 3) 借款用途：select2 关联下拉 —— 注入选项并触发 change，写入 _text 显示值
  if (${F.purpose ? 'true' : 'false'}) {
    var pFd = ${fd('purpose')}, pWant = ${get('purpose')}, pText = ${get('purposeText')};
    var sel = el(pFd);
    if (sel) {
      var has = false;
      for (var j = 0; j < sel.options.length; j++) { if (sel.options[j].value === pWant) { has = true; break; } }
      if (!has) { var o = document.createElement('option'); o.value = pWant; o.text = pText; sel.appendChild(o); }
      sel.value = pWant;
      try { if (window.jQuery) window.jQuery(sel).trigger('change'); } catch (x) {}
      var pTextFd = ${fd('purposeText')};
      if (pTextFd) { var pt = el(pTextFd); if (pt) pt.value = pText; }
      try {
        var box = sel.closest ? sel.closest('.xform_relation_select') : null;
        var chosen = box ? box.querySelector('.select2-chosen') : document.querySelector('.select2-chosen');
        if (chosen) chosen.textContent = pText;
      } catch (x) {}
      fire(pFd);
    } else { out.log.push('miss:purpose'); }
  }

  // 4) 收款信息子表：收款类型 + 收款人 + 实际收款人
  if (${F.payeeType ? 'true' : 'false'}) {
    setv(${fd('payeeType')}, ${get('payeeType')}, 'payeeType');
    fire(${fd('payeeType')});
  }
  function setRel(kMain, kText, kSelected, extra) {
    var mainFd = F_ID(kMain);
    if (!mainFd) return;
    var textFd = F_ID(kText);
    if (textFd) setv(textFd, V_OF(kText), kText);
    setv(mainFd, V_OF(kMain), kMain);
    var selFd = F_ID(kSelected);
    if (selFd) setv(selFd, V_OF(kSelected), kSelected);
    for (var e = 0; e < extra.length; e++) {
      var fk = extra[e][0], sfx = extra[e][1];
      var sub = F_ID(fk);
      if (sub) setv(sub, V_OF(fk), fk);
    }
    var flag = document.querySelector("[flagid='" + mainFd + "']");
    var show = flag ? flag.querySelector('.relationChoose_textShow') : null;
    if (show) show.textContent = V_OF(kText);
    fire(mainFd);
    if (textFd) fire(textFd);
  }
  setRel('payee', 'payeeText', 'payeeSelected', []);
  setRel('actualPayee', 'actualPayeeText', 'actualPayeeSelected', [
    ['actualPayeeDataFdId', 'dataFdId'], ['actualPayeeDataSourceId', 'dataSourceId'], ['actualPayeeDataModelName', 'dataModelName']
  ]);
  // 4.1) 收款人（关联选择）带出：银行卡号 / 收款银行名称 —— 正常选人时 OA 按 outputparams 自动回填，直接写隐藏域不会触发，这里补写
  if (${F.payeeBankCard ? 'true' : 'false'}) { setv(${fd('payeeBankCard')}, ${get('payeeBankCard')}, 'payeeBankCard'); fire(${fd('payeeBankCard')}); }
  if (${F.payeeBankName ? 'true' : 'false'}) { setv(${fd('payeeBankName')}, ${get('payeeBankName')}, 'payeeBankName'); fire(${fd('payeeBankName')}); }

  // 5) 金额：小写 + 子表收款金额（触发 OA 联动：大写 / 可冲账金额 / 收款金额合计）
  if (${F.amount ? 'true' : 'false'}) { setv(${fd('amount')}, ${get('amount')}, 'amount'); fire(${fd('amount')}); }
  if (${F.payeeAmount ? 'true' : 'false'}) { setv(${fd('payeeAmount')}, ${get('payeeAmount')}, 'payeeAmount'); fire(${fd('payeeAmount')}); }

  // 等 OA 联动跑完；大写没算出来或不一致时回写本地算好的大写
  await sleep(900);
  var dxEl = ${F.amountUpper ? `el(${fd('amountUpper')})` : 'null'};
  if (dxEl) {
    var want = ${get('amountUpper')};
    if (!dxEl.value || dxEl.value !== want) { dxEl.value = want; out.log.push('upper-fixed'); }
  }
  return JSON.stringify(out);
})()`;
}

/** 回读所有字段（只回读字段映射里声明过的控件） */
function buildVerifyExpr(payload) {
  const F = payload.fieldIds || {};
  const keys = Object.keys(F);
  return `(function(){
  ${JS_HELPERS}
  var F = ${JSON.stringify(F)};
  var keys = ${JSON.stringify(keys)};
  var out = {};
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i]; var e = el(F[k]);
    out[k] = e ? String(e.value == null ? "" : e.value) : null;
  }
  return JSON.stringify(out);
})()`;
}

/** 比较回读值与期望值（金额类按数值比，其余按去空白字符串比） */
function checkVerify(payload, got) {
  const F = payload.fieldIds || {};
  const V = payload.fields || {};
  const bad = [];
  const numKeys = new Set(['amount', 'payeeAmount', 'canOffset', 'total']);
  for (const k of Object.keys(F)) {
    const g = got ? got[k] : null;
    if (g == null) { bad.push(`${k}(控件不存在)`); continue; }
    if (numKeys.has(k)) {
      const gn = Number(String(g).replace(/,/g, '')); const wn = Number(String(V[k] == null ? 0 : V[k]).replace(/,/g, ''));
      if (!Number.isFinite(gn) || Math.abs(gn - wn) > 0.001) bad.push(`${k}(${g}≠${V[k]})`);
    } else if (String(g).trim() !== String(V[k] == null ? '' : V[k]).trim()) {
      bad.push(`${k}(${String(g).trim().slice(0, 24)}≠${String(V[k] || '').trim().slice(0, 24)})`);
    }
  }
  return bad;
}

/**
 * 暂存四件套（Com_GetEventObject 兜底 + preOldSubmit + isSubmit=false + _saveDoc）。
 * 照抄收款模板：表单无签章控件时往页面全局 fileIds 注入兜底个人签章附件（2026-12-23 实测可成功暂存）。
 */
function buildSaveExpr(signFdAttId) {
  return `(function(){
  var out = {};
  try {
    if (typeof fileIds !== "undefined" && fileIds.length === 0) {
      ${signFdAttId ? `fileIds.push({ fdAttId: ${esc(signFdAttId)} }); out.sign = "injected";` : ''}
    }
  } catch(e) { out.signErr = e.message; }
  if (!window.__geeo_patched) {
    try {
      var origGeeo = Com_GetEventObject;
      Com_GetEventObject = function(){ try { return origGeeo.apply(this, arguments); } catch(e) { return null; } };
      window.__geeo_patched = true;
    } catch(e) { out.geeo = e.message; }
  }
  try {
    Com_Parameter.preOldSubmit = { type: "click", currentTarget: { title: "暂存" }, srcElement: { innerText: "暂存", title: "暂存" } };
    Com_Parameter.isSubmit = false;
  } catch(e) { out.param = e.message; }
  if (typeof _saveDoc === "function") {
    try { new Function('_saveDoc()')(); out.how = "_saveDoc"; return JSON.stringify(out); }
    catch(e) { out.saveErr = e.message; }
  }
  // 退路：点工具栏上的「暂存」按钮
  var cands = document.querySelectorAll(".lui_toolbar_btn_c, a, div, span, button");
  for (var i = 0; i < cands.length; i++) {
    var el = cands[i];
    var t = (el.innerText || el.textContent || "").replace(/\\s/g, "");
    if (t === "暂存" && el.offsetHeight > 0) { el.click(); out.how = "btn"; return JSON.stringify(out); }
  }
  out.err = "no-save-btn";
  return JSON.stringify(out);
})()`;
}

/**
 * 取保存后的单据标识（fdId / 编号 / 主题）。
 * 新增页（method=add）本身就有预生成的 input[name=fdId] 与 Xform_ObjectInfo.mainDocId，
 * 暂存被 OA 弹窗拦下时页面仍停在 add，不能拿它当已保存。
 * 只有地址栏跳到带 fdId= 的查看/编辑页，或页面已离开 add 且出现 32 位 fdId，才算真的存下了。
 */
const EV_DOC_BASE = `(function(){
  var out = { fdId: null, docNo: null, url: location.href.slice(0, 200), onAdd: /method=add/.test(location.href) };
  var m = location.href.match(/fdId=([0-9a-f]{32})/);
  if (m) out.fdId = m[1];
  if (!out.fdId && !out.onAdd) {
    var f = document.querySelector("input[name='fdId']");
    if (f && /^[0-9a-f]{32}$/.test(f.value || "")) out.fdId = f.value;
  }
  var n = document.querySelector("input[name='fdNumber'], #fdNumber, [name='fdNumber']");
  if (n) { var nv = n.value != null ? n.value : n.innerText; if (nv && String(nv).trim()) out.docNo = String(nv).trim(); }
  var s = document.querySelector("input[name='docSubject']"); if (s && s.value) out.subject = s.value.slice(0, 160);
  return JSON.stringify(out);
})()`;
/** 编号兜底：OA 保存后可能把编号渲染成普通文本（不是 input[name=fdNumber]），按配置的编号正则从页面文字里找 */
function evDocExpr(docNoPattern) {
  const pat = String(docNoPattern || '');
  if (!pat) return EV_DOC_BASE;
  return `(function(){
    var o = JSON.parse(${JSON.stringify(EV_DOC_BASE)});
    if (!o.docNo) {
      var t = (document.body && document.body.innerText) || '';
      try { var m = t.match(new RegExp(${JSON.stringify(pat)})); if (m) o.docNo = m[0]; } catch (e) {}
    }
    return JSON.stringify(o);
  })()`;
}

function writeResult(file, obj) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) { log('写结果文件失败：', e.message); }
}

async function waitPage(c, payload) {
  const F = payload.fieldIds || {};
  const keys = Object.keys(F).filter((k) => F[k]);
  const probe = `(function(){
    ${JS_HELPERS}
    var keys = ${JSON.stringify(keys)};
    var F = ${JSON.stringify(F)};
    var n = 0, miss = [];
    for (var i = 0; i < keys.length; i++) { if (el(F[keys[i]])) n++; else miss.push(keys[i]); }
    return JSON.stringify({ ready: document.readyState, n: n, total: keys.length, miss: miss.slice(0, 6), url: location.href.slice(0, 160), title: document.title.slice(0, 60) });
  })()`;
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < WAIT_PAGE_MS) {
    await sleep(700);
    const r = await c.ev(probe);
    if (r && !r.__exc) {
      last = r;
      if (r.ready === 'complete' && r.n === r.total) return { ok: true, info: r };
    }
  }
  return { ok: false, info: last || {} };
}

async function saveAndWait(c, signFdAttId, docNoPattern) {
  const out = { attempts: 0 };
  const saveExpr = buildSaveExpr(signFdAttId || '');
  const evDoc = evDocExpr(docNoPattern);
  for (let a = 0; a < SAVE_ATTEMPTS; a++) {
    out.attempts = a + 1;
    const d0 = c.dialogs.length;
    const r = await c.ev(saveExpr);
    out.save = r;
    log(`  暂存尝试 ${a + 1}：`, JSON.stringify(r));
    const t0 = Date.now();
    let fdId = null;
    let blocked = null;
    while (Date.now() - t0 < WAIT_SAVE_MS) {
      await sleep(900);
      const d = await c.ev(evDoc);
      if (d && d.fdId) { fdId = d.fdId; out.doc = d; break; }
      const nd = c.dialogs.slice(d0);
      if (nd.length && Date.now() - t0 > 2500) {
        blocked = nd;
        out.doc = d;
        break;
      }
    }
    if (fdId) {
      out.fdId = fdId;
      for (let i = 0; i < 6 && !(out.doc && out.doc.docNo); i++) {
        await sleep(800);
        const d = await c.ev(evDoc);
        if (d && (d.docNo || d.fdId)) out.doc = Object.assign({}, out.doc, d);
      }
      return out;
    }
    if (blocked) {
      out.blocked = blocked;
      if (blocked.some((x) => /签章|不能|必填|请|失败|错误/.test(String(x.msg || '')))) break;
    }
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const inFile = args.find((a) => !a.startsWith('--'));
  if (!inFile) throw new Error('用法：node tools/oa_loan_fill.js <输入 JSON> [--dry]');
  const payload = JSON.parse(fs.readFileSync(path.resolve(inFile), 'utf8'));
  const id = payload.id;
  const resultFile = dry ? null : payload.resultFile;
  log(`借款填表开始：id=${id} book=${payload.meta && payload.meta.book} 金额(小写)=${payload.fields && payload.fields.amount}${dry ? ' [dry]' : ''}`);

  let c = null;
  const done = (obj) => { writeResult(resultFile, Object.assign({ id, at: new Date().toISOString() }, obj)); };
  try {
    const addUrl = payload.addUrl;
    if (!addUrl) throw new Error('输入缺少 addUrl');
    c = await openTab(null);
    log(`已新开标签页并导航到 OA 新增页`);
    await c.send('Page.navigate', { url: addUrl });

    const wp = await waitPage(c, payload);
    if (!wp.ok) {
      throw new Error(`OA 新增页表单未加载出来（${JSON.stringify(wp.info)}）。请确认 Chrome 已登录 OA 且能打开借款凭单新增页`);
    }
    log(`表单已就绪（${wp.info.n}/${wp.info.total} 个控件）`);
    await sleep(600);

    const fill = await c.ev(buildFillExpr(payload));
    log('填表结果：', JSON.stringify(fill));
    if (fill && fill.__exc) throw new Error('填表脚本执行异常：' + fill.__exc);
    if (fill && Array.isArray(fill.log) && fill.log.some((x) => String(x).startsWith('miss:'))) {
      throw new Error('有控件没找到：' + fill.log.filter((x) => String(x).startsWith('miss:')).join('、'));
    }
    await sleep(1200);

    const verify = await c.ev(buildVerifyExpr(payload));
    const bad = checkVerify(payload, verify);
    log('回读校验：', bad.length ? ('未通过 ' + bad.join('、')) : '通过', JSON.stringify(verify));
    if (bad.length) {
      const msg = '填表校验未通过（未暂存）：' + bad.join('、');
      done({ status: 'failed', error: msg, verify, dialogs: c.dialogs.slice(0) });
      log('✗ ' + msg);
      if (dry) await c.close().catch(() => null); else c.detach();
      process.exitCode = 1;
      return;
    }

    if (dry) {
      log('✓ [dry] 填表与回读校验通过，未点暂存、未写结果文件');
      await c.close().catch(() => null);
      return;
    }

    const sv = await saveAndWait(c, payload.signFdAttId || '', payload.docNoPattern || '');
    const dialogs = c.dialogs.slice(0);
    if (sv.fdId) {
      const docNo = (sv.doc && sv.doc.docNo) || null;
      done({ status: 'saved', fdId: sv.fdId, docNo, verify, dialogs, save: sv });
      log(`✓ 已暂存 OA 草稿：fdId=${sv.fdId} 编号=${docNo || '(未取到)'}`);
      await c.close().catch(() => null);
    } else {
      const blockMsgs = (sv.blocked || dialogs || []).map((d) => d.msg).filter(Boolean);
      const msg = (blockMsgs.length
        ? 'OA 弹窗拦下，未暂存：' + blockMsgs.join('；')
        : '点了暂存但没有拿到单据 fdId（页面仍停在新增页，未保存成功）')
        + '。已填内容仍留在打开的标签页里，可人工核对后处理';
      done({ status: 'failed', error: msg.slice(0, 400), verify, dialogs, save: sv });
      log('✗ ' + msg);
      log('标签页保留供人工查看：' + ((sv.doc && sv.doc.url) || addUrl));
      c.detach();
      process.exitCode = 1;
    }
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('✗ 填表失败：' + msg);
    done({ status: 'failed', error: msg.slice(0, 400), dialogs: c ? c.dialogs.slice(0) : [] });
    if (c) { if (dry) await c.close().catch(() => null); else c.detach(); }
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('ERR:', (e && e.message) || e);
  process.exit(1);
});
