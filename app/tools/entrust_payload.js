'use strict';
/**
 * 资金计划 → 委托付款 payload 生成（离线，读 raw JSON，不连 OA）
 *
 * 用法：
 *   node tools/entrust_payload.js --raw=tests/fixtures/entrust/plan_nh_202612003.json --rows=3,5 --out=tmp/entrust_in.json
 *   node tools/entrust_payload.js --raw=... --rows=3 --amount=3=25000 --date=2026-12-05
 *     --amount=行号=元 可改金额（可多次）
 * 输出：fill.js 直接可吃的数组 JSON（stdout 或 --out 文件）
 */
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('../backend/app/config');
const M = require('../backend/domain/rules/entrustPayMap');

function arg(name, def) {
  const hit = process.argv.slice(2).find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}
function all(name) {
  return process.argv.slice(2).filter(a => a.startsWith(`--${name}=`)).map(a => a.slice(name.length + 3));
}

const rawPath = arg('raw');
if (!rawPath) { console.error('缺 --raw=<raw JSON 路径>'); process.exit(2); }
const date = arg('date', new Date().toISOString().slice(0, 10));
const rowsArg = arg('rows', '');
const want = rowsArg ? rowsArg.split(',').map(s => Number(s.trim())).filter(Number.isInteger) : null;
const amounts = new Map(all('amount').map(s => { const [i, v] = s.split('='); return [Number(i), Math.round(Number(v) * 100)]; }));

const R = load().rules;
const raw = JSON.parse(fs.readFileSync(path.resolve(rawPath), 'utf8'));
const plan = M.parsePlan(raw, R);
if (plan.warnings) console.error('单头告警: ' + plan.warnings.join('；'));

const picked = plan.rows.filter(r => !want || want.includes(r.rowIndex));
if (!picked.length) { console.error(`没有可发起的行（可选行号：${plan.rows.map(r => r.rowIndex).join(',')}）`); process.exit(3); }

const out = [];
for (const row of picked) {
  if (row.blocked) { console.error(`行 ${row.rowIndex} 阻断：${row.blockReasons.join('、')}`); continue; }
  const opts = { applyDate: date };
  if (amounts.has(row.rowIndex)) opts.amountCents = amounts.get(row.rowIndex);
  try {
    out.push(M.buildPayload(plan, row, opts, R));
  } catch (e) {
    console.error(`行 ${row.rowIndex} 构造失败：${e.message}`);
  }
}
if (!out.length) process.exit(4);

const json = JSON.stringify(out, null, 1);
const outFile = arg('out');
if (outFile) { fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true }); fs.writeFileSync(path.resolve(outFile), json); console.error(`已写 ${outFile}（${out.length} 条）`); }
else console.log(json);
