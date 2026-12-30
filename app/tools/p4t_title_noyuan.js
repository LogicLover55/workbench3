'use strict';
// P4 三次修订（11-26 13:38）只读证据清单：标题里有「可能是金额、但后面没有『元』」的数字段的 OA 单据
//   不改口径、不改规则；只从 test.db 取数，按 流程类型 × 流程模板（单号前缀）分组，每组最多 5 张，供用户去 OA 核实。
//   范围：标题按现行口径（oa-amount.json#title.pattern：数字+元）取不到金额的单据（取得到的标题金额已被认定，不在待核实范围）。
//   用法：bin\node.exe --disable-warning=ExperimentalWarning tools\p4t_title_noyuan.js → tmp/p4t_title_noyuan.json（再由 tools/p4t_title_noyuan_xlsx.py 转 xlsx）
const fs = require('fs');
const path = require('path');
const { load } = require('../backend/app/config');
const dbm = require('../backend/repo/db');
const N = require('../backend/domain/rules');
const { parseCents } = require('../backend/domain/rules/_kit');
const cfg = load(); const db = dbm.open(cfg); const R = cfg.rules;

const docs = db.prepare('SELECT id, doc_no, fd_id, process_type, title, amount_cents, amount_source, business_scope, project, business_date, completed_at FROM v3_oa_document ORDER BY id').all();
const fr = db.prepare('SELECT oa_id, field_key, field_name, field_value FROM v3_oa_document_field ORDER BY id').all();
const by = new Map(); for (const f of fr) { if (!by.has(f.oa_id)) by.set(f.oa_id, []); by.get(f.oa_id).push(f); }
const tplOf = d => { const x = String(d.doc_no || '').match(/^[A-Za-z\-]+(?:\([A-Za-z]+\))?/); return x ? x[0] : '(无前缀)'; };
const ptName = k => { const v = (R.processTypes.types || {})[k] || {}; return v.name || k; };

// 「只取表单」口径：与现行规则同一函数，只是把标题层去掉（种类口径的字段名、已入库表单金额规则不变），取不到 → null
const RF = JSON.parse(JSON.stringify(R));
RF.oaAmount.sourceOrder = RF.oaAmount.formSourceCodes.slice();
for (const k of RF.oaAmount.kinds.list) { k.sourceOrder = RF.oaAmount.formSourceCodes.slice(); k.onMissing = 'block'; }
const formAmount = d => { const a = N.oaAmount.amountOf(N.oaAmount.docOf(d), by.get(d.id) || [], RF, { labelMap: cfg.oaFieldMap.map }); return a.ok ? a : null; };
const curAmount = d => N.oaAmount.amountOf(N.oaAmount.docOf(d), by.get(d.id) || [], R, { labelMap: cfg.oaFieldMap.map });
const titleRe = new RegExp(R.oaAmount.title.pattern, String(R.oaAmount.title.flags || '').replace(/g/g, ''));

/** 标题里疑似金额的数字段（不带「元」）；返回 [{text, cents, kind, context}] */
function suspects(title) {
  let t = String(title || '');
  const blank = (s, re) => s.replace(re, m => ' '.repeat(m.length));   // 同长度抹掉，保留位置
  // 1) 日期 / 时间：YYYY-MM-DD（日 ≤31，且后面不是数字或千分位逗号）、YYYY-MM、YYYY年MM月DD日、HH:MM(:SS)
  t = blank(t, /(19|20)\d{2}[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])(?![\d,，.])/g);
  t = blank(t, /(19|20)\d{2}[-/.](0?[1-9]|1[0-2])(?![\d])/g);
  t = blank(t, /(19|20)\d{2}\s*年(\s*\d{1,2}\s*月)?(\s*\d{1,2}\s*日)?/g);
  t = blank(t, /\d{1,2}\s*月(\s*\d{1,2}\s*日)?/g);
  t = blank(t, /\b\d{1,2}:\d{2}(:\d{2})?\b/g);
  const out = [];
  const re = /\d[\d,，]*(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(t))) {
    const raw = m[0].replace(/[,，]+$/, '');
    const s = m.index; const e = s + raw.length;
    const before = t.slice(Math.max(0, s - 1), s); const after = t.slice(e, e + 4);
    if (/[A-Za-z]/.test(before) || /^[A-Za-z]/.test(after)) continue;                       // 单号 / 编码 / 100MW 等
    if (/^\s*(期|号|个|人|台|次|%|％|吨|米|方|km|公里|天|项|份|张|笔|批|标段|季度|年度|届|层|栋|#|号楼|kV|KV|MW|kW|KW|W|V)/.test(after)) continue;   // 非金额单位
    if (/^\s*元/.test(after)) continue;                                                     // 带「元」的已由现行口径处理
    if (/^第/.test(t.slice(Math.max(0, s - 1), s))) continue;                                 // 第 N
    const digits = raw.replace(/[,，]/g, '');
    const hasSep = /[,，]/.test(raw); const hasDec = /\.\d{1,2}$/.test(raw);
    const intPart = digits.split('.')[0];
    if (!hasSep && !hasDec && intPart.length >= 8) continue;                                 // 长整数：单号 / 流水号
    if (!hasSep && !hasDec && Number(intPart) < 100) continue;                               // 小整数：序号 / 天数
    if (hasSep && !/^\d{1,3}([,，]\d{3})+(\.\d+)?$/.test(raw)) continue;                      // 逗号不是千分位
    let kind = '数字后不带「元」';
    if (/^\s*万\s*元/.test(after)) kind = '单位为「万元」（现行正则不认）';
    else if (/^\s*[)）]\s*元/.test(after)) kind = '数字与「元」被括号隔开';
    else if (/^\s*万/.test(after)) kind = '单位为「万」';
    else if (e >= t.trimEnd().length) kind = '标题末尾数字（不带「元」）';
    const cents = parseCents(digits);
    if (cents == null) continue;
    out.push({ text: raw + (kind.startsWith('单位为') ? after.match(/^\s*万\s*元?/)[0].trim() : ''), cents: kind.startsWith('单位为') ? cents * 10000 : cents, kind, context: String(title).slice(Math.max(0, s - 12), Math.min(String(title).length, e + 8)) });
  }
  return out;
}

const groups = new Map(); const groupsY = new Map(); const totalByGroup = new Map(); const totalByType = {};
const refFields = d => (by.get(d.id) || []).filter(f => /金额|合计|小写|价税/.test(f.field_name || '') && !/大写/.test(f.field_name || '')).map(f => ({ name: String(f.field_name).trim(), value: f.field_value, cents: parseCents(f.field_value) }));
for (const d of docs) {
  const k = `${d.process_type || '(空)'}|${tplOf(d)}`;
  totalByGroup.set(k, (totalByGroup.get(k) || 0) + 1);
  totalByType[d.process_type] = (totalByType[d.process_type] || 0) + 1;
  const hasYuan = titleRe.test(String(d.title || ''));   // 标题已有「数字+元」：现行口径已认定，另列附表
  const sus = suspects(d.title);
  if (!sus.length) continue;
  const ref = refFields(d);
  const fa = formAmount(d); const ca = curAmount(d);
  const same = fa ? sus.some(x => x.cents === fa.amountCents) : null;
  const row = {
    oaId: d.id, docNo: d.doc_no, fdId: d.fd_id, processType: d.process_type, processTypeLabel: ptName(d.process_type), template: tplOf(d),
    title: d.title, suspects: sus, suspectText: sus.map(x => x.text).join(' / '), suspectKinds: [...new Set(sus.map(x => x.kind))].join('；'),
    suspectYuan: sus.map(x => (x.cents / 100).toFixed(2)).join(' / '),
    formAmountCents: fa ? fa.amountCents : null, formAmountSource: fa ? (fa.fieldName ? `表单「${fa.fieldName}」` : (fa.fieldKey ? `表单字段 ${(Object.entries(cfg.oaFieldMap.map).find(([, v]) => v === fa.fieldKey) || [fa.fieldKey])[0]}` : fa.reason)) : null,
    consistent: same == null ? '表单无金额，无法比对' : (same ? '一致' : '不一致'),
    currentState: ca.ok ? (ca.notRequired ? '无需金额' : `已取到（${ca.tier === R.oaAmount.title.sourceCode ? '标题' : '表单'}）`) : '阻断（OA 金额待定）',
    currentAmountCents: ca.ok ? ca.amountCents : null,
    inScope: d.business_scope === R.status.inScopeCode, project: d.project, businessDate: d.business_date || d.completed_at,
    refFieldsText: ref.map(f => `${f.name}=${f.value}`).join('；'), refConsistent: ref.length ? (ref.some(f => f.cents != null && sus.some(x => x.cents === f.cents)) ? '有字段与标题数字相同' : '无相同') : '表单无金额类字段',
    titleHasYuan: hasYuan, titleYuanCents: hasYuan ? N.oaAmount.titleAmount(d.title, R) : null,
  };
  const G = hasYuan ? groupsY : groups;
  if (!G.has(k)) G.set(k, []);
  G.get(k).push(row);
}
const pack = G => { const out = [];
for (const [k, rows] of [...G].sort((a, b) => a[0].localeCompare(b[0]))) {
  // 每组最多 5 张：优先有表单金额（可比对）的，其次范围内，再按 id
  const pick = rows.slice().sort((a, b) => (b.formAmountCents != null) - (a.formAmountCents != null) || (b.inScope - a.inScope) || a.oaId - b.oaId).slice(0, 5);
  out.push({ key: k, processType: rows[0].processType, processTypeLabel: rows[0].processTypeLabel, template: rows[0].template,
    groupTotal: totalByGroup.get(k), matched: rows.length, withForm: rows.filter(r => r.formAmountCents != null).length,
    consistent: rows.filter(r => r.consistent === '一致').length, inconsistent: rows.filter(r => r.consistent === '不一致').length,
    blockedNow: rows.filter(r => r.currentState.startsWith('阻断')).length, kinds: [...new Set(rows.flatMap(r => r.suspects.map(x => x.kind)))],
    samples: pick, allDocNos: rows.map(r => r.docNo) });
}
return out; };
const out = pack(groups); const outY = pack(groupsY);
const res = { generatedAt: new Date().toISOString(), db: 'db/test.db（只读）', titlePattern: R.oaAmount.title.pattern, docs: docs.length,
  matchedDocs: out.reduce((s, g) => s + g.matched, 0), groupCount: out.length, groups: out,
  withYuan: { matchedDocs: outY.reduce((s, g) => s + g.matched, 0), groupCount: outY.length, groups: outY } };
fs.mkdirSync(path.join(cfg.root, 'tmp'), { recursive: true });
fs.writeFileSync(path.join(cfg.root, 'tmp', 'p4t_title_noyuan.json'), JSON.stringify(res, null, 1));
console.log(JSON.stringify({ docs: res.docs, matchedDocs: res.matchedDocs, groupCount: res.groupCount, withYuan: outY.map(g => [g.key, g.groupTotal, g.matched, g.samples[0].suspectText, g.samples[0].title.slice(0, 70)]), groups: out.map(g => [g.key, g.groupTotal, g.matched, g.withForm, g.consistent, g.inconsistent, g.blockedNow, g.kinds.join('|'), g.samples[0] && g.samples[0].suspectText, g.samples[0] && g.samples[0].title.slice(0, 60)]) }, null, 1));
