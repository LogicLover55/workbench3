'use strict';
/**
 * Golden replay（2026-12-16 收口）：固定数据库快照 + 固定口径配置，逐张单据重算
 * 「预检（preview） + 生成（generate 纯算）」并归一化输出，与基线 JSON 逐字段比对。
 *
 * 为什么需要它（审计结论）：规则的语义原先只靠散落注释和按日期命名的测试保护；口径重构
 * （预检=生成、domain/rules 接管 legacy 等）最怕的是「悄悄算错几毛钱」。本工具把 711 张
 * in_scope 单据的真实事实 + 当前 config/rules 下的完整输出冻结成基线，任何规则/模板/配置
 * 改动导致输出变化都会在这里暴露成可读 diff——是有意改动就 `--update` 刷新基线，
 * 不是有意改动就当成回归。
 *
 * 快照来源：app/db/test.db 的 gzip 副本 tests/fixtures/golden_replay.db.gz（只读、与 live 隔离）。
 * 基线：tests/fixtures/golden_replay.json
 *
 * 用法（在 FinanceWorkbench/app 下）：
 *   bin/node.exe --disable-warning=ExperimentalWarning tools/golden_replay.js             # 校验（有差异退出码 1）
 *   bin/node.exe --disable-warning=ExperimentalWarning tools/golden_replay.js --update    # 重新生成基线
 *   bin/node.exe --disable-warning=ExperimentalWarning tools/golden_replay.js --json
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { makeTmpFile } = require('../tests/_tmp');

const APP = path.resolve(__dirname, '..');
const FIX_DB = path.join(APP, 'tests', 'fixtures', 'golden_replay.db.gz');
const FIX_JSON = path.join(APP, 'tests', 'fixtures', 'golden_replay.json');

function materialize() {
  if (!fs.existsSync(FIX_DB)) throw new Error(`缺少快照：${FIX_DB}`);
  const out = makeTmpFile(`wb3_golden_replay_${process.pid}.db`);
  fs.writeFileSync(out, zlib.gunzipSync(fs.readFileSync(FIX_DB)));
  return out;
}

function normChoice(c) {
  if (!c) return null;
  // 2026-12-18：needChoice 新增 input 型（收工程款填上交公司管理费比例），没有 options，
  // 归一化成 ['input:<key>'] 以区别于 options 型
  if (c.kind === 'input' && c.input && c.input.key) return ['input:' + c.input.key];
  return ((c.options || []).map(o => o.key)).sort();
}

/** 对快照库逐张 in_scope 单据重算并归一化（不含时间戳/生成时间等易变字段） */
function snapshot(dbPath) {
  process.env.WB3_DB = dbPath;
  const svc = require('../backend/app/queries/services/voucherDraftService');
  const dbm = require('../backend/repo/db');
  const { load } = require('../backend/app/config');
  const db = dbm.open(load(), { write: false });
  const docs = db.prepare("SELECT id, process_type FROM oa_document WHERE business_scope='in_scope' ORDER BY id").all();
  db.close();
  const out = [];
  for (const d of docs) {
    let pv, gen;
    try { pv = svc.preview({ oaIds: [d.id] }).items[0]; } catch (e) { pv = { _err: e.message }; }
    try { gen = svc.generate({ oaIds: [d.id] }); } catch (e) { gen = { _err: e.message }; }
    out.push({
      id: d.id,
      type: d.process_type,
      pv: pv && pv._err ? { err: pv._err } : {
        ready: !!pv.ready,
        needChoice: normChoice(pv.needChoice),
        blockers: (pv.blockers || []).map(b => b.code),
        warnings: (pv.warnings || []).map(w => w.code),
        mode: pv.mode, template: pv.template, variant: pv.variant,
        subject: pv.subject ? [pv.subject.subjectCode || null, pv.subject.subjectName || null] : null,
      },
      gen: gen && gen._err ? { err: gen._err } : {
        ok: !!gen.ok,
        needChoice: normChoice(gen.needChoice),
        blockers: (gen.blockers || []).map(b => b.code),
        warnings: (gen.warnings || []).map(w => w.code),
        drafts: (gen.drafts || []).map(dr => ({
          book: dr.book, period: dr.period, sourceType: dr.sourceType,
          totalDebitCents: dr.totalDebitCents, totalCreditCents: dr.totalCreditCents,
          lines: (dr.lines || []).map(l => [l.side, l.subjectCode, l.amountCents, l.cf || null]),
        })),
      },
    });
  }
  return out;
}

function build() {
  const tmp = materialize();
  try { return snapshot(tmp); } finally { try { require('../backend/app/queries/_runtime').close(); } catch (_) {} try { fs.unlinkSync(tmp); } catch (_) {} }
}

function diffSnap(base, cur) {
  const diffs = [];
  const bm = new Map(base.map(x => [x.id, x]));
  for (const c of cur) {
    const b = bm.get(c.id);
    if (!b) { diffs.push({ id: c.id, field: '(new doc)' }); continue; }
    for (const f of ['type', 'pv', 'gen']) {
      if (JSON.stringify(b[f]) !== JSON.stringify(c[f])) diffs.push({ id: c.id, type: c.type, field: f, before: b[f], after: c[f] });
    }
    bm.delete(c.id);
  }
  for (const id of bm.keys()) diffs.push({ id, field: '(doc removed)' });
  return diffs;
}

function verify() {
  if (!fs.existsSync(FIX_JSON)) throw new Error(`缺少基线：${FIX_JSON}（先跑 tools/golden_replay.js --update）`);
  const base = JSON.parse(fs.readFileSync(FIX_JSON, 'utf8'));
  const cur = build();
  const diffs = diffSnap(base, cur);
  return { ok: diffs.length === 0, checked: cur.length, baseCount: base.length, diffs };
}

function update() {
  const cur = build();
  fs.writeFileSync(FIX_JSON, JSON.stringify(cur));
  return { ok: true, checked: cur.length };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('用法：tools/golden_replay.js [--update] [--json]');
      process.exit(0);
    }
    if (args.includes('--update')) {
      const r = update();
      console.log(`golden 基线已更新：${r.checked} 张单 → ${FIX_JSON}`);
      process.exit(0);
    }
    const r = verify();
    if (args.includes('--json')) console.log(JSON.stringify(r, null, 2));
    else if (r.ok) console.log(`Golden replay OK：${r.checked} 张单逐张一致（预检 + 生成输出与基线完全相同）`);
    else {
      console.log(`Golden replay DRIFT：${r.diffs.length} 处差异（检查 ${r.checked} 张，基线 ${r.baseCount} 张）`);
      for (const d of r.diffs.slice(0, 20)) {
        console.log(`  #${d.id} ${d.type || ''} ${d.field}`);
        if (d.before !== undefined) console.log(`    基线：${JSON.stringify(d.before).slice(0, 300)}\n    现值：${JSON.stringify(d.after).slice(0, 300)}`);
      }
      if (r.diffs.length > 20) console.log(`  ……其余 ${r.diffs.length - 20} 处，加 --json 看全量`);
      console.log('若是口径/模板的有意改动：tools/golden_replay.js --update 刷新基线并随改动一起提交。');
    }
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    console.error(`golden_replay 运行失败：${e && e.stack ? e.stack : e}`);
    process.exitCode = 2;
  }
}

module.exports = { build, verify, update, diffSnap };
