'use strict';
/**
 * 抓 NCC 全量账簿树（AccBookTreeRef.do）→ app/data/ncc/accbooks.json
 *
 * 用途：新建账套向导的「NCC 账簿」候选来源。向导发现时会自动尝试实时抓取并刷新本缓存；
 * 本脚本用于手工刷新 / 排障（需 Chrome 9222 已登录 NCC，会话可用）。
 *
 * 用法：bin\node.exe --disable-warning=ExperimentalWarning tools\ncc_accbooks.js
 * 输出：{ fetchedAt, source, count, items:[{pk,name,code,financeorgname,orgPk,orgPkV}] }
 */
const fs = require('node:fs');
const path = require('node:path');
const apiDir = require('../backend/lib/selfpaths').nccApiDir(process.env.NCC_API_DIR);
const client = require(path.join(apiDir, 'client.js'));

const OUT = path.join(__dirname, '..', 'data', 'ncc', 'accbooks.json');

(async () => {
  const body = {
    keyword: '', pid: '', pageInfo: { pageSize: 50, pageIndex: -1 }, isQuickSearch: true,
    queryCondition: { searchFlag: true, isShowUnit: false, isDataPowerEnable: 'Y', DataPowerOperationCode: 'fi', isgrouppower: false },
    refRelyCondition: {},
  };
  const r = await client.post('/nccloud/uapbd/ref/AccBookTreeRef.do', body, { busiaction: '账簿参照' });
  if (r && (r.__err || r.error)) {
    console.error('抓取失败：' + String(r.__err || (r.error && r.error.message) || '未知错误').slice(0, 300));
    process.exit(1);
  }
  const rows = (r && r.data && r.data.datarows) || [];
  const items = rows.map(x => {
    const n = (x && x.nodeData) || {};
    return {
      pk: String(x.refpk || x.key || n.pk_accountingbook || ''),
      name: String(x.name || x.title || n.refname || '').trim(),
      code: x.refcode || x.code || n.refcode || null,
      financeorgname: n.financeorgname || null,
      orgPk: n.pk_corp || n.pk_parent_corp || null,
      orgPkV: n.pk_org_v || null,
    };
  }).filter(x => x.pk && x.name);
  if (!items.length) { console.error('抓取结果为空（datarows=0）'); process.exit(1); }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const out = { fetchedAt: new Date().toISOString().slice(0, 19).replace('T', ' '), source: 'NCC AccBookTreeRef.do', count: items.length, items };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1), 'utf8');
  console.log(`NCC 账簿树已写入 ${path.relative(path.join(__dirname, '..'), OUT)}：${items.length} 本`);
})().catch(e => { console.error('抓取异常：' + (e && e.message ? e.message : e)); process.exit(1); });
