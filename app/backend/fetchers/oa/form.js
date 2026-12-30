'use strict';
/**
 * 3.0 原生：OA 单据表单结构解析（只读）
 *
 * 原实现：legacy/v1_workbench/oa_form_fetch.js（2026-12-17 原生化，解析口径保持一致）
 * 原理：详情页 HTML 里只有少数字段有 value（计算字段、明细行是 JS 渲染的），
 *      所以在 OA 页面内建一个隐藏 iframe 真实渲染详情，再读 [flagid] 节点的值，
 *      同时从页面内嵌的字段定义 JSON 取 name→label 映射，得到「字段名 → 值」的完整结构。
 *
 * 输出：app/data/oa/oa_form.json
 *   { fetchedAt, forms: { fdId: { docNo, title, project, category, amount, amountField,
 *                                 amountSource, fields: { label: value }, tables, approval, fetchedAt } } }
 *
 * 用法：
 *   node backend/fetchers/oa/form.js                 # 补「标题取不到金额」的单据（增量，已缓存跳过）
 *   node backend/fetchers/oa/form.js --force         # 忽略缓存，重解析目标集
 *   node backend/fetchers/oa/form.js --fd=xxx,yyy    # 指定 fdId
 *   node backend/fetchers/oa/form.js --docno=^CLSQD  # 按单号正则批量解析
 *   node backend/fetchers/oa/form.js --project=proj_a --limit=20
 *   node backend/fetchers/oa/form.js --all-missing   # 所有项目（含「其他」）
 *
 * 与旧脚本的差异：旧脚本默认目标集依赖 v1 的 oa_view.build()（结合 NCC 凭证匹配结果筛「需要记账且金额取不到」）；
 * 原生版改为按 3.0 自己的清单口径筛：oa_done 里标题取不到金额、项目不是「其他/unknown」、未缓存的单据。
 * 显式 --fd / --docno / --project / --limit 的语义与旧脚本一致（3.0 同步链路全部走 --fd）。
 */
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { openOaPage } = require('./client');

const APP = path.resolve(__dirname, '..', '..', '..');
const OA_DATA = path.join(APP, 'data', 'oa');
const DEFAULT_OUT = path.join(OA_DATA, 'oa_form.json');
const DEFAULT_DONE = path.join(OA_DATA, 'oa_done.json');

// ---------- 中文大写金额 → 数字 ----------
const CN_DIGIT = { 零: 0, 壹: 1, 贰: 2, 叁: 3, 肆: 4, 伍: 5, 陆: 6, 柒: 7, 捌: 8, 玖: 9 };
const CN_UNIT = { 拾: 10, 佰: 100, 仟: 1000 };
function cnAmount(s) {
  const str = String(s || '').replace(/[人民币元整角分圆]/g, '').trim();
  if (!str) return null;
  let total = 0, section = 0, num = 0, seen = false;
  for (const ch of str) {
    if (CN_DIGIT[ch] != null) { num = CN_DIGIT[ch]; seen = true; }
    else if (CN_UNIT[ch]) { section += (num || 1) * CN_UNIT[ch]; num = 0; seen = true; }
    else if (ch === '万') { section = (section + num) * 10000; total += section; section = 0; num = 0; seen = true; }
    else if (ch === '亿') { total = (total + section + num) * 100000000; section = 0; num = 0; seen = true; }
  }
  const v = total + section + num;
  return seen && v > 0 ? v : null;
}
function toNum(v) {
  const s = String(v == null ? '' : v).replace(/[,，\s元]/g, '');
  const m = s.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

// ---------- 按类目/单号取本单金额 ----------
// 携程差旅申请单：金额取 OA 单据的「收款总金额」（= 补助总金额 + 个人差旅支付总金额）。
function chengjiAmount(fieldsMap) {
  for (const key of ['收款总金额', '补助总金额', '总金额合计']) {
    const v = toNum(fieldsMap[key]);
    if (v != null) return { amount: v, field: key, source: '携程规则' };
  }
  return { amount: null, field: '', source: '携程规则' };
}
function amountOf(t, main, fieldsMap, tables) {
  if (/^CLSQD/i.test(t.docNo || '')) return chengjiAmount(fieldsMap);
  return pickAmount(main);
}

// ---------- 从字段里挑「本单金额」 ----------
// 排除：累计/历史/目前/在途/已冲/剩余/余额/税率/单价/数量/税额/大写（都不是本次发生额）
const BAD_LABEL = /累计|历史|目前|在途|已冲|冲账|剩余|余额|税率|单价|数量|税额|含税单价|大写|本次可/;
// 优先级：从最具体到最宽泛
const AMOUNT_ORDER = [
  /^本次结算总金额/,
  /^本次申请进度款金额/,
  /^本次结算金额/,
  /^本次付款金额/,
  /^本次借款金额/,
  /^本次报销金额/,
  /^收款总金额/,
  /^收款金额合计/,
  /^报销金额/,
  /^付款金额/,
  /^借款金额/,
  /^本次.*金额/,
  /金额合计/,
  /^合计/,
  /^价税合计/,
  /含税金额/,
  /金额/,
];
function pickAmount(fields) {
  // fields: [{name, label, value}]；主表字段 name 不含「.」
  const main = fields.filter((f) => f.label && !/\./.test(f.name));
  const titled = main.filter((f) => /金额|合计|价款|价税|本金/.test(f.label));
  const usable = titled.filter((f) => !BAD_LABEL.test(f.label));
  for (const re of AMOUNT_ORDER) {
    // 同一优先级下可能有多个字段（如「总金额合计」为 0、「订票总金额」有值），逐个试，取第一个 >0 的
    for (const hit of usable.filter((f) => re.test(f.label))) {
      const n = toNum(hit.value);
      if (n != null && n > 0) return { amount: n, field: hit.label, source: '字段' };
    }
  }
  // 兜底：大写金额
  const cnField = main.find((f) => /大写/.test(f.label) && cnAmount(f.value) != null);
  if (cnField) return { amount: cnAmount(cnField.value), field: cnField.label, source: '大写反解' };
  return null;
}

// ---------- 页面内渲染表达式（与原脚本逐字一致） ----------
function exprFor(fdId, waitMs) {
  return `(async function(){
    var f=document.createElement('iframe');
    f.style.cssText='position:fixed;left:-9999px;top:0;width:1400px;height:1000px;border:0';
    f.src='/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${fdId}';
    document.body.appendChild(f);
    await new Promise(function(res){ f.onload=res; setTimeout(res, 15000); });
    await new Promise(function(res){ setTimeout(res, ${waitMs}); });
    var d=f.contentDocument;
    if(!d){ try{f.remove();}catch(e){} return {error:'no document'}; }
    var html=d.documentElement.innerHTML;
    var defs={}, m;
    var re=/\\{"name":"((?:fd_[0-9A-Za-z_]+)(?:\\.[a-z_0-9]+)?)","label":"([^"]*)"/g;
    while((m=re.exec(html))) defs[m[1]]=m[2];
    function extractApproval(win){
      var found=[];
      (function walk(w){
        try{
          var dd=w.document; if(!dd) return;
          var tabs=[].slice.call(dd.querySelectorAll('table'));
          for(var i=0;i<tabs.length;i++){
            var tb=tabs[i];
            if(!tb.rows||!tb.rows.length) continue;
            var h=(tb.rows[0].innerText||'').replace(/\\s+/g,'');
            if(h.indexOf('节点名称')>=0 && h.indexOf('操作者')>=0){
              found=[].slice.call(tb.rows).map(function(tr){
                return [].slice.call(tr.cells).map(function(c){return (c.innerText||'').replace(/\\s+/g,' ').trim();});
              }).filter(function(r){return r.length>=4 && /^\\d{4}-\\d{2}-\\d{2}/.test(r[0]);})
                .map(function(r){return {time:r[0], node:r[1], who:r[2], action:r[3], note:(r[4]||'').replace(/\\s+/g,' ').trim()};});
              return;
            }
          }
          for(var j=0;j<w.frames.length;j++){ if(found.length) return; walk(w.frames[j]); }
        }catch(e){}
      })(win);
      return found;
    }
    var out=[], sub=[];
    d.querySelectorAll('[flagid]').forEach(function(n){
      var k=n.getAttribute('flagid');
      var v=(n.value!=null&&n.value!=='')?n.value:(n.innerText||n.textContent||'');
      v=String(v).trim().replace(/\\s+/g,' ');
      if(!v||v.indexOf('RestXFormFieldStyleById')>=0||v.indexOf('Com_IncludeFile')>=0) return;
      var mm=k.match(/^(.*?)\\.(\\d+)\\.(.*)$/);
      if(mm){ var base=mm[1]+'.'+mm[3]; sub.push([base, Number(mm[2]), defs[base]||'', v.slice(0,120)]); }
      else out.push([k, defs[k]||'', v.slice(0,120)]);
    });
    var title=(d.title||'').slice(0,120);
    var approval=extractApproval(f.contentWindow);
    try{f.remove();}catch(e){}
    return {main:out, sub:sub, approval:approval, title:title};
  })()`;
}

// 批量渲染（并发 N 个 iframe，一次 CDP 调用返回 N 条）
function exprForBatch(fdIds, waitMs) {
  return `(async function(){
    var ids=${JSON.stringify(fdIds)};
    function sleep(ms){return new Promise(function(r){setTimeout(r,ms)});}
    function one(fd){
      return (async function(){
        var f=document.createElement('iframe');
        f.style.cssText='position:fixed;left:-9999px;top:0;width:1400px;height:1000px;border:0';
        f.src='/km/review/km_review_main/kmReviewMain.do?method=view&fdId='+fd;
        document.body.appendChild(f);
        await new Promise(function(res){ f.onload=res; setTimeout(res, 15000); });
        await sleep(${waitMs});
        var d=f.contentDocument;
        if(!d){ try{f.remove();}catch(e){} return {fd:fd, fields:[]}; }
        var html=d.documentElement.innerHTML;
        var defs={}, m;
        var re=/\\{"name":"((?:fd_[0-9A-Za-z_]+)(?:\\.[a-z_0-9]+)?)","label":"([^"]*)"/g;
        while((m=re.exec(html))) defs[m[1]]=m[2];
        function extractApproval(win){
          var found=[];
          (function walk(w){
            try{
              var dd=w.document; if(!dd) return;
              var tabs=[].slice.call(dd.querySelectorAll('table'));
              for(var i=0;i<tabs.length;i++){
                var tb=tabs[i];
                if(!tb.rows||!tb.rows.length) continue;
                var h=(tb.rows[0].innerText||'').replace(/\\s+/g,'');
                if(h.indexOf('节点名称')>=0 && h.indexOf('操作者')>=0){
                  found=[].slice.call(tb.rows).map(function(tr){
                    return [].slice.call(tr.cells).map(function(c){return (c.innerText||'').replace(/\\s+/g,' ').trim();});
                  }).filter(function(r){return r.length>=4 && /^\\d{4}-\\d{2}-\\d{2}/.test(r[0]);})
                    .map(function(r){return {time:r[0], node:r[1], who:r[2], action:r[3], note:(r[4]||'').replace(/\\s+/g,' ').trim()};});
                  return;
                }
              }
              for(var j=0;j<w.frames.length;j++){ if(found.length) return; walk(w.frames[j]); }
            }catch(e){}
          })(win);
          return found;
        }
        var out=[], sub=[];
        d.querySelectorAll('[flagid]').forEach(function(n){
          var k=n.getAttribute('flagid');
          var v=(n.value!=null&&n.value!=='')?n.value:(n.innerText||n.textContent||'');
          v=String(v).trim().replace(/\\s+/g,' ');
          if(!v||v.indexOf('RestXFormFieldStyleById')>=0||v.indexOf('Com_IncludeFile')>=0) return;
          var mm=k.match(/^(.*?)\\.(\\d+)\\.(.*)$/);
          if(mm){ var base=mm[1]+'.'+mm[3]; sub.push([base, Number(mm[2]), defs[base]||'', v.slice(0,120)]); }
          else out.push([k, defs[k]||'', v.slice(0,120)]);
        });
        var approval=extractApproval(f.contentWindow);
        try{f.remove();}catch(e){}
        return {fd:fd, main:out, sub:sub, approval:approval};
      })();
    }
    return await Promise.all(ids.map(one));
  })()`;
}

/** 标题金额（同 v1 oa_view.amountFromTitle）：用于默认目标集判断「标题取不到金额」 */
function amountFromTitle(t) {
  const m = String(t || '').match(/([\d,]+(?:\.\d+)?)\s*元/);
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

/**
 * 目标集选择
 * @param {{rows:Array, forms:object, fd?:string, docno?:string, project?:string, force?:boolean, limit?:number, allMissing?:boolean}} o
 */
function selectTargets(o = {}) {
  const rows = o.rows || [];
  const forms = o.forms || {};
  const limit = Number(o.limit) || 0;
  if (o.fd) {
    const ids = String(o.fd).split(',').map((s) => s.trim()).filter(Boolean);
    return ids.map((id) => rows.find((r) => r.fdId === id) || { fdId: id, docNo: '', title: '' });
  }
  if (o.docno) {
    const re = new RegExp(o.docno);
    let items = rows.filter((r) => re.test(r.docNo || '')).map((r) => ({
      fdId: r.fdId, docNo: r.docNo, title: r.title, project: r.project || '', category: r.category || '',
    }));
    if (o.project) items = items.filter((x) => x.project === o.project);
    if (!o.force) items = items.filter((x) => !forms[x.fdId]);
    return limit ? items.slice(0, limit) : items;
  }
  // 默认：清单里标题取不到金额、项目不是「其他/unknown」、未缓存的单据
  // （--all-missing 放开「标题有金额」与「其他/unknown」两个限制；--force 忽略缓存）
  let items = rows
    .filter((r) => (o.allMissing ? true : amountFromTitle(r.title) == null))
    .filter((r) => (o.project ? r.project === o.project : (o.allMissing ? true : !['其他', 'unknown'].includes(r.project || '其他'))))
    .filter((r) => (o.force ? true : !forms[r.fdId]))
    .map((r) => ({ fdId: r.fdId, docNo: r.docNo, title: r.title, project: r.project || '', category: r.category || '', hasAmount: false }));
  return limit ? items.slice(0, limit) : items;
}

/** 把一次渲染结果写入 cache.forms（纯函数式写入传入的 cache 对象） */
function handleForm(cache, t, v, fetchedAt) {
  cache.forms = cache.forms || {};
  const fields = (v.main || []).map(([name, label, value]) => ({ name, label, value }));
  const fieldsMap = {};
  for (const f of fields) if (f.label) fieldsMap[f.label] = f.value;

  // 子表：flagid 形如 fd_parent.<行号>.fd_child → 按「表名.字段」聚成行数组
  const tables = {};
  for (const [base, row, label, value] of (v.sub || [])) {
    if (!label) continue;
    const tname = label.split('.')[0] || base;
    tables[tname] = tables[tname] || [];
    tables[tname][row] = tables[tname][row] || {};
    tables[tname][row][label.replace(/^[^.]+\./, '')] = value;
  }
  for (const k of Object.keys(tables)) tables[k] = tables[k].filter(Boolean);

  const amt = amountOf(t, fields, fieldsMap, tables);
  cache.forms[t.fdId] = {
    docNo: t.docNo || '', title: t.title || '', project: t.project || '', category: t.category || '',
    amount: amt ? amt.amount : null,
    amountField: amt ? amt.field : '',
    amountSource: amt ? amt.source : '',
    fields: fieldsMap,
    tables,
    approval: (v.approval || []),
    fetchedAt,
  };
  return amt;
}

function parseArgs(argv) {
  const args = argv || [];
  const argOf = (k, def) => { const a = args.find((x) => x.startsWith('--' + k + '=')); return a ? a.split('=').slice(1).join('=') : def; };
  const has = (k) => args.includes('--' + k);
  return {
    force: has('force'), fd: argOf('fd', ''), project: argOf('project', ''), limit: Number(argOf('limit', '0')) || 0,
    allMissing: has('all-missing'), docno: argOf('docno', ''), concurrency: Math.max(1, Number(argOf('concurrency', '1')) || 1),
    done: argOf('done', '') || DEFAULT_DONE, out: argOf('out', '') || DEFAULT_OUT,
  };
}

/**
 * 解析表单结构（写 cache 文件）
 * @param {object} opt 见 parseArgs；额外支持 page / log / cacheData（测试注入）
 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const doneFile = opt.done || DEFAULT_DONE;
  const outFile = opt.out || DEFAULT_OUT;
  const concurrency = Math.max(1, Number(opt.concurrency) || 1);
  const oa = store.readJsonSafe(doneFile, { rows: [] });
  const cache = opt.cacheData || store.readJsonSafe(outFile, { forms: {} });
  cache.forms = cache.forms || {};
  const list = selectTargets({
    rows: oa.rows || [], forms: cache.forms, fd: opt.fd, docno: opt.docno, project: opt.project,
    force: !!opt.force, limit: opt.limit, allMissing: !!opt.allMissing,
  });
  log(`待解析 ${list.length} 条${opt.force ? '（强制重解析）' : ''}`);
  if (!list.length) return { parsed: 0, ok: 0, noAmt: 0, fail: 0, total: Object.keys(cache.forms).length };

  const own = !opt.page;
  const page = opt.page || await openOaPage();
  let ok = 0, noAmt = 0, fail = 0, i = 0;
  const stampNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  const handle = (t, v) => {
    const amt = handleForm(cache, t, v, stampNow());
    if (amt) { ok++; log(`  ✓ ${t.docNo || t.fdId} → ${amt.amount}（${amt.field}）`); }
    else { noAmt++; log(`  ○ ${t.docNo || t.fdId} 未识别到金额字段`); }
  };

  try {
    if (concurrency > 1) {
      for (let s = 0; s < list.length; s += concurrency) {
        const batch = list.slice(s, s + concurrency);
        let res = null;
        for (let attempt = 1; attempt <= 2 && !res; attempt++) {
          const r = await page.evaluate(exprForBatch(batch.map((x) => x.fdId), attempt === 1 ? 1500 : 3500), { timeoutMs: 90000 });
          const val = r && r.result && r.result.value;
          if (Array.isArray(val) && val.some((x) => x && x.main && x.main.length)) res = val;
        }
        const byFd = {};
        for (const x of (res || [])) if (x && x.fd) byFd[x.fd] = x;
        for (const t of batch) {
          i++;
          const v = byFd[t.fdId];
          if (!v || !v.main || !v.main.length) { fail++; log(`  ✗ 渲染失败 ${t.docNo || t.fdId}`); continue; }
          handle(t, v);
        }
        store.atomicWrite(outFile, JSON.stringify(cache, null, 1));
        log(`  … ${Math.min(s + concurrency, list.length)}/${list.length}`);
      }
    } else {
      for (const t of list) {
        i++;
        let v = null;
        for (let attempt = 1; attempt <= 2 && !v; attempt++) {
          const r = await page.evaluate(exprFor(t.fdId, attempt === 1 ? 2000 : 3500), { timeoutMs: 30000 });
          const val = r && r.result && r.result.value;
          if (val && val.main && val.main.length) v = val;
        }
        if (!v) { fail++; log(`  ✗ 渲染失败 ${t.docNo || t.fdId}`); continue; }
        handle(t, v);
        if (i % 5 === 0) store.atomicWrite(outFile, JSON.stringify(cache, null, 1));
      }
    }
  } finally { if (own) page.close(); }

  cache.fetchedAt = stampNow();
  store.atomicWrite(outFile, JSON.stringify(cache, null, 1));
  log(`解析完成：取到金额 ${ok} 条，无金额字段 ${noAmt} 条，失败 ${fail} 条 → ${path.basename(outFile)}（累计 ${Object.keys(cache.forms).length} 条）`);
  return { parsed: list.length, ok, noAmt, fail, total: Object.keys(cache.forms).length };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  run({ ...a, log: (m) => console.error(m) })
    .catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = {
  cnAmount, toNum, chengjiAmount, amountOf, pickAmount, amountFromTitle,
  exprFor, exprForBatch, selectTargets, handleForm, run, parseArgs, DEFAULT_OUT, DEFAULT_DONE,
};
