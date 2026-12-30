'use strict';
/**
 * 3.0 原生：转账通知单「填制单位 / 往来单位」补全（只读）
 *
 * 原实现：legacy/v1_workbench/oa_units_fetch.js（2026-12-17 原生化）
 * 只处理标题含「转账通知单」的单据；从 OA 流程详情页的隐藏 input 读取：
 *   fd_3c5543fe4d146e 填制单位 / fd_3c55441107ae8e 往来单位 / fd_3c5544119a2a16 往来单位编码
 * 缓存：app/data/oa/oa_units.json { fetchedAt, units: { fdId: { fill, peer, issue, docNo } } }（只补新增 fdId）
 *
 * 用法：node backend/fetchers/oa/units.js [--fd=id1,id2] [--from=<oa_done.json>] [--out=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { openOaPage } = require('./client');

const APP = path.resolve(__dirname, '..', '..', '..');
const OA_DATA = path.join(APP, 'data', 'oa');
const DEFAULT_CACHE = path.join(OA_DATA, 'oa_units.json');
const DEFAULT_DONE = path.join(OA_DATA, 'oa_done.json');

/** 在 OA 页面上下文解析详情页隐藏 input（与旧脚本的表达式一致） */
const unitExpr = (fdId) => `fetch(${JSON.stringify(`/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${fdId}`)},{credentials:'include'}).then(r=>r.text()).then(t=>{
  var d=new DOMParser().parseFromString(t,'text/html');
  function v(n){var e=d.querySelector('input[name="extendDataFormInfo.value('+n+'.name)"]');return e?e.value:'';}
  return {fill:v('fd_3c5543fe4d146e'),peer:v('fd_3c55441107ae8e'),issue:v('fd_3c5544119a2a16')};
})`;

/** 待补目标：--fd 定向补抓；否则清单里标题含「转帐/转账通知单」的单据 */
function targetsOf(rows, fdArg) {
  if (fdArg) {
    return String(fdArg).split(',').map((s) => s.trim()).filter(Boolean)
      .map((fdId) => ({ fdId, title: '转账通知单（定向补抓）' }));
  }
  return (rows || []).filter((r) => /转[帐账]通知单/.test(r.title || ''));
}

/**
 * 补全单位缓存（只补缓存里没有的 fdId）
 * @param {{fd?:string, done?:string, cache?:string, cacheData?:object, page?:object, log?:Function}} opt
 */
async function fetchUnits(opt = {}) {
  const log = opt.log || (() => {});
  const cacheFile = opt.cache || DEFAULT_CACHE;
  const oaFile = opt.done || DEFAULT_DONE;
  const oa = JSON.parse(fs.readFileSync(oaFile, 'utf-8'));
  const targets = targetsOf(oa.rows || [], opt.fd);
  const cache = opt.cacheData || store.readJsonSafe(cacheFile, { fetchedAt: '', units: {} });
  cache.units = cache.units || {};
  const missing = targets.filter((r) => !cache.units[r.fdId]);
  log(`清单 ${path.basename(oaFile)}：资金类流程 ${targets.length} 条，已缓存 ${targets.length - missing.length}，待补 ${missing.length}`);

  let ok = 0, fail = 0;
  if (missing.length) {
    const own = !opt.page;
    const page = opt.page || await openOaPage();
    try {
      for (const r of missing) {
        try {
          const res = await page.evaluate(unitExpr(r.fdId));
          const v = res && res.result && res.result.value;
          if (v && (v.fill || v.peer)) {
            cache.units[r.fdId] = { fill: v.fill || '', peer: v.peer || '', issue: v.issue || '', docNo: r.docNo || '' };
            ok++;
          } else { fail++; }
        } catch (e) { fail++; }
        if (ok % 20 === 0 && ok) log(`  进度 ${ok}/${missing.length}`);
      }
    } finally { if (own) page.close(); }
    cache.fetchedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    store.backupFile(cacheFile);
    store.atomicWrite(cacheFile, JSON.stringify(cache, null, 1));
    log(`补全 ${ok} 条，失败 ${fail} 条，缓存已写入 ${path.basename(cacheFile)}`);
  } else {
    log('无需补全');
  }
  return { cache, ok, fail, targets: targets.length, missing: missing.length };
}

async function run(opt = {}) { return fetchUnits(opt); }

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { fd: val('fd'), done: val('from'), cache: val('out') };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  fetchUnits({ ...a, log: (m) => console.log(m) })
    .catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { unitExpr, targetsOf, fetchUnits, run, parseArgs, DEFAULT_CACHE, DEFAULT_DONE };
