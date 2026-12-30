'use strict';
// 只读诊断：标题里有数字段但没带“元”的 OA 单据（当前口径不认），按流程类型列样本
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const db = new DatabaseSync('db/test.db', { readOnly: true });
const docs = db.prepare(`select id,doc_no,process_type,category_v1,title,amount_cents,amount_source,business_date from oa_document`).all();
const fld = db.prepare(`select field_name,field_value from oa_document_field where oa_id=? and (field_name like '%金额%' or field_name like '%合计%' or field_name like '%价税%' or field_name like '%结算额%')`);
const withYuan = /(\d[\d,]*(?:\.\d{1,2})?)\s*元/;
const out = {};
for (const d of docs) {
  const t = d.title || '';
  if (withYuan.test(t)) continue;
  // 以“-”分段，找纯数字段（允许千分位与两位小数），排除日期/年份/单号样式
  const segs = t.split(/[-—_－]/).map(s => s.trim());
  const nums = segs.filter(s => /^\d{1,3}(,\d{3})*(\.\d{1,2})?$|^\d+(\.\d{1,2})?$/.test(s))
    .filter(s => !/^(19|20)\d{2}$/.test(s) && !/^\d{8,}$/.test(s.replace(/,/g, '')));
  if (!nums.length) continue;
  const k = d.process_type || '(空)';
  const fields = fld.all(d.id).map(f => `${f.field_name}=${String(f.field_value).slice(0, 30)}`);
  const titleCents = Math.round(parseFloat(nums[nums.length - 1].replace(/,/g, '')) * 100);
  (out[k] = out[k] || []).push({ doc_no: d.doc_no, title: t.slice(0, 90), 标题数字段: nums.join(' / '), 当前金额: d.amount_cents, 当前来源: d.amount_source, 与当前金额一致: d.amount_cents === titleCents, 表单金额字段: fields.join('; ').slice(0, 160) });
}
const summary = Object.entries(out).map(([k, v]) => ({ 类型: k, 单数: v.length, 标题数与当前金额一致: v.filter(x => x.与当前金额一致).length, 当前取不到金额: v.filter(x => x.当前金额 == null || x.当前金额 === 0).length })).sort((a, b) => b.单数 - a.单数);
console.log(JSON.stringify(summary));
for (const [k, v] of Object.entries(out)) {
  const pick = [...v.filter(x => x.当前金额 == null || x.当前金额 === 0).slice(0, 2), ...v.filter(x => x.与当前金额一致).slice(0, 2), ...v.filter(x => !x.与当前金额一致 && x.当前金额).slice(0, 1)].slice(0, 4);
  console.log('## ' + k);
  for (const x of pick) console.log(JSON.stringify(x));
}
fs.writeFileSync('reports/标题无元金额_样本_20261126.json', JSON.stringify({ summary, detail: out }, null, 1));
