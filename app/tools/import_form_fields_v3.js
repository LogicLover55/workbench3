'use strict';
/**
 * 表单字段导入（3.0 版）：OA 表单快照 oa_form.json → oa_document_field
 *
 * 背景（2026-12-08 排查）：3.0 的同步流程**不写字段表**，oa_document_field 历史上只由 2.1 的
 * workbench2/tools/import_form_fields.js 写入。3.0 独立运行后新增的单据因此「零字段」
 * （790 行里 177 行，其中 11-23 之后新增的 46 行有 42 行零字段）。本工具补这个缺口。
 *
 * 与 2.1 版的**刻意差异**（2.1 版不能直接移植到 3.0）：
 *   1. 不做 `DELETE FROM oa_document_field` 全量重灌 —— 3.0 表里有 4586 行 source='oa_detail'
 *      （详情页解析，同一 field_key 有多行：档案 PK / 「(显示值)」/ 标签文案）。清表会把
 *      party_b 的「(显示值)」行一起冲掉，正是 2026-12-08 修对方单位为空的依赖。本工具只 INSERT。
 *   2. 默认只处理「当前零字段」的单据；已有字段的一律整单跳过，避免与 oa_detail 数据打架。
 *      --include-partial 放开为「只补该单缺失的 field_name」。
 *   3. field_key 按 config/oa-field-map.json#map 映射（与 2.1 同口径）；未登记标签 key 留 NULL，
 *      由 tools/audit_field_keys.js 另行列出待补。
 *
 * 用法：
 *   node tools/import_form_fields_v3.js                    # dry-run，只统计
 *   node tools/import_form_fields_v3.js --apply            # 写库（幂等，可重复跑）
 *   node tools/import_form_fields_v3.js --from=<path>      # 指定快照
 *   node tools/import_form_fields_v3.js --include-partial  # 已有字段的单也补缺失项
 *   node tools/import_form_fields_v3.js --docno=ERP-XMCG   # 只处理单号前缀匹配的单
 */
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..');
const { withWriteTx, now, logOperation } = require(path.join(APP, 'backend', 'localwrite', '_core'));
const dbm = require(path.join(APP, 'backend', 'repo', 'db'));

const argv = process.argv.slice(2);
const argOf = (k, def) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=').slice(1).join('=') : def; };
const APPLY = argv.includes('--apply');
const PARTIAL = argv.includes('--include-partial');
const DOCNO = argOf('docno', '');
const SRC = argOf('from', path.join(APP, 'backend', 'fetchers', 'v1', 'data', 'oa_form.json'));
const FIELD_MAP = path.join(APP, 'config', 'oa-field-map.json');

function main() {
  if (!fs.existsSync(SRC)) {
    console.error('找不到表单快照：' + SRC);
    process.exit(1);
  }
  const snap = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const forms = snap.forms || {};
  const fetchedAt = snap.fetchedAt || null;
  const labelToKey = (JSON.parse(fs.readFileSync(FIELD_MAP, 'utf8')).map) || {};

  // 只读连接取单据清单与现有字段
  const cfgFn = require(path.join(APP, 'backend', 'app', 'config')).load;
  const cfg = cfgFn();
  const ro = dbm.open(cfg, {});
  const docs = ro.prepare('SELECT id, fd_id, doc_no FROM oa_document').all();
  const existing = {};
  for (const r of ro.prepare('SELECT oa_id, field_name FROM oa_document_field').all()) {
    (existing[r.oa_id] = existing[r.oa_id] || new Set()).add(r.field_name);
  }
  ro.close();

  const byFd = new Map(docs.map(d => [d.fd_id, d]));

  let snapCount = 0, matched = 0, skippedHas = 0, planRows = 0, noKey = 0;
  const plan = [];
  const noKeyLabels = {};
  for (const [fdId, f] of Object.entries(forms)) {
    snapCount++;
    const doc = byFd.get(fdId);
    if (!doc) continue;
    if (DOCNO && !String(doc.doc_no).startsWith(DOCNO)) continue;
    matched++;
    const have = existing[doc.id];
    // 保守：已有任何字段的单整单跳过（除非 --include-partial）
    if (have && have.size && !PARTIAL) { skippedHas++; continue; }
    const fields = f.fields || {};
    for (const [label, val] of Object.entries(fields)) {
      const v = val == null ? '' : String(val).trim();
      if (!v) continue;
      if (have && have.has(label)) continue;      // 已有同名字段，不覆盖
      const key = labelToKey[label] || null;
      if (!key) { noKey++; noKeyLabels[label] = (noKeyLabels[label] || 0) + 1; }
      plan.push([doc.id, label, v, key, fetchedAt]);
      planRows++;
    }
  }

  console.log('快照：' + path.basename(SRC) + '，' + snapCount + ' 单，fetchedAt=' + (fetchedAt || '-'));
  console.log('匹配到库内单据 ' + matched + '，其中已有字段而跳过 ' + skippedHas + ' 单');
  console.log('待写入 ' + planRows + ' 行（跨 ' + new Set(plan.map(p => p[0])).size + ' 单）');
  if (noKey) {
    const top = Object.entries(noKeyLabels).sort((a, b) => b[1] - a[1]).slice(0, 8).map(x => x[0] + '×' + x[1]);
    console.log('  其中 ' + noKey + ' 行的标签在 oa-field-map.json 未登记（field_key 留 NULL）：' + top.join('、'));
  }

  if (!APPLY) {
    console.log('\n（dry-run；加 --apply 写库）');
    return;
  }
  if (!planRows) { console.log('无待写入行，结束'); return; }

  const ts = now();
  const written = withWriteTx(db => {
    const ins = db.prepare(`INSERT INTO oa_document_field
      (oa_id, field_name, field_value, fetched_at, field_key, is_manual, source)
      VALUES (?,?,?,?,?,0,'oa_form')`);
    let n = 0;
    for (const [oaId, name, value, key, at] of plan) { ins.run(oaId, name, value, at || ts, key); n++; }
    // 审计：按单汇总，不逐行刷 log
    const perDoc = {};
    for (const p of plan) perDoc[p[0]] = (perDoc[p[0]] || 0) + 1;
    for (const [oaId, cnt] of Object.entries(perDoc)) {
      logOperation(db, {
        operationType: 'import_form_fields', objectType: 'oa_document', objectId: oaId,
        after: { source: 'oa_form', fields: cnt, snapshot: path.basename(SRC), fetchedAt },
        operator: 'tool:import_form_fields_v3',
      });
    }
    return n;
  });
  console.log('\n已写入 ' + written + ' 行（source=oa_form），审计已记 operation_log');
}

try { main(); } finally { }
