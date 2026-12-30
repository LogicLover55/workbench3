'use strict';
/**
 * 规则/口径统一闸门（2026-12-23）—— 任何账号、任何会话提交前跑同一条命令：
 *   node tools/check_rules.js            # 守卫测试 + 生产库口径冲突审计
 *   node tools/check_rules.js --staged   # 额外扫描已暂存改动的「新硬编码」（pre-commit 钩子调用）
 *
 * 做三件事：
 *   1) 跑守卫测试：清单一致性(manifest) / 规则层纯度(purity) / 配置不变量(config) / 硬编码护栏(hardcode_guard) / 口径冲突审计测试
 *   2) 对生产库（config/app.json#db，只读）跑口径冲突审计；库不存在则跳过并提示
 *   3) --staged：git diff --cached 新增行扫描——写死人名/公司名/税号、硬编码状态码集合、中文关键词清单/正则
 *      均拦下；确属个案的可在该行加 `// hardcode-guard: allow <原因>`（评审可见）
 *
 * 退出码：0 通过；1 有违规；2 执行异常。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const APP = path.resolve(__dirname, '..');
const REPO = path.resolve(APP, '..');
const NODE = process.execPath;

const GUARD_TESTS = [
  'tests/rules/manifest.test.js',
  'tests/rules/purity.test.js',
  'tests/rules/config.test.js',
  'tests/rules/hardcode_guard.test.js',
  'tests/fixes/caliber_conflict_audit_20261223.test.js',
];

function runTestFile(rel) {
  const r = spawnSync(NODE, ['--disable-warning=ExperimentalWarning', '--test', rel], { cwd: APP, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
}

function runLiveAudit() {
  const tool = path.join(APP, 'tools', 'audit_caliber_conflicts.js');
  const r = spawnSync(NODE, ['--disable-warning=ExperimentalWarning', tool], { cwd: APP, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (r.status === 2 && /数据库不存在/.test(out)) return { ok: true, skipped: true, out: out.split(/\r?\n/)[0] };
  return { ok: r.status === 0, out };
}

/** 新增行静态扫描（启发式；只查 diff 的 + 行） */
function checkStagedDiff() {
  const cfg = require(path.join(APP, 'backend', 'app', 'config')).load();
  const R = cfg.rules;
  const terms = [...new Set([
    ...(R.loan.selfTransfer.applicants || []),
    ...(R.loan.knownPersons || []),
    ...(R.loan.staffOnlyKeywords || []),
    ...(R.identity.me || []),
    ...(R.invoiceBuyer.allowKeywords || []),
    ...(R.invoiceBuyer.allowTaxNos || []),
    R.voucherRender.internalCounterparty,
  ].map(x => String(x || '').trim()).filter(Boolean))];
  const diff = spawnSync('git', ['diff', '--cached', '-U0', '--', 'app/backend', 'app/frontend/src'], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (diff.status !== 0) return { ok: true, skipped: true, violations: [], note: '（无法读取 git diff，跳过变更扫描）' };
  return scanAddedLines(diff.stdout || '', terms);
}

function scanAddedLines(text, terms) {
  const violations = [];
  let file = null; let lineNo = 0;
  const skipFile = f => !f || f.startsWith('backend/domain/rules/') || f.startsWith('backend/app/configValidators/')
    || f.startsWith('tests/') || f.startsWith('tools/') || f.startsWith('backup/') || f.startsWith('config/');
  const STATUS_RE = /(?:===|!==)\s*['"](?:closed|not_applicable|no_action|exception|new|waiting_[a-z_]+)['"]|new Set\(\s*\[[^\]]*['"](?:closed|not_applicable|no_action)['"]/;
  const CN_ALT_RE = /\/[^/\n]*[\u4e00-\u9fa5][^/\n]*\|[^/\n]*[\u4e00-\u9fa5][^/\n]*\//;
  const cjkStringsInArray = s => {
    const arrs = s.match(/\[[^\[\]]*\]/g) || [];
    let max = 0;
    for (const a of arrs) {
      const strs = a.match(/'[^']*'|"[^"]*"|`[^`]*`/g) || [];
      const n = strs.filter(x => /[\u4e00-\u9fa5]/.test(x)).length;
      if (n > max) max = n;
    }
    return max;
  };
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith('+++ b/')) { const p = raw.slice(6); file = p.startsWith('app/') ? p.slice(4) : p; continue; }
    if (raw.startsWith('--- ')) continue;
    const h = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { lineNo = Number(h[1]); continue; }
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
    const content = raw.slice(1);
    const cur = lineNo++; // 新增行行号
    if (skipFile(file)) continue;
    const trimmed = content.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    if (content.includes('hardcode-guard: allow')) continue;
    const code = content.replace(/\/\/[^\n]*$/, '');
    const add = (rule, msg) => violations.push({ file, line: cur, rule, msg, code: trimmed.slice(0, 140) });
    for (const t of terms) if (code.includes(t)) add('hardcode-term', `写死受控词「${t}」，请改读 config/rules`);
    if (file.startsWith('backend/') && STATUS_RE.test(code)) add('hardcode-status', '硬编码状态码/已终结集合，请改读 config/rules/status.json');
    if (CN_ALT_RE.test(code)) add('hardcode-regex', '含中文候选词的正则，请迁到 config/rules 并由规则纯函数读取');
    if (cjkStringsInArray(code) >= 3) add('hardcode-list', '含 3 个以上中文项的内联清单，请迁到 config/rules');
  }
  return { ok: violations.length === 0, skipped: false, violations };
}

function main() {
  const staged = process.argv.includes('--staged');
  const failed = [];
  console.log('── 规则/口径检查 ──');

  // 1) 守卫测试
  for (const t of GUARD_TESTS) {
    const r = runTestFile(t);
    if (r.ok) console.log(`  ✓ ${t}`);
    else {
      console.log(`  ✗ ${t}`);
      failed.push({ name: t, detail: r.out.split(/\r?\n/).filter(l => /^not ok|error:|AssertionError|Error:/.test(l)).slice(0, 12).join('\n') || r.out.slice(-1500) });
    }
  }

  // 2) 生产库冲突审计
  const audit = runLiveAudit();
  if (audit.skipped) console.log(`  · 口径冲突审计：${audit.out || '数据库不存在，跳过'}`);
  else if (audit.ok) console.log('  ✓ 口径冲突审计（生产库只读）');
  else { console.log('  ✗ 口径冲突审计（生产库只读）'); failed.push({ name: 'audit_caliber_conflicts', detail: audit.out }); }

  // 3) 暂存变更扫描
  if (staged) {
    const d = checkStagedDiff();
    if (d.skipped) console.log(`  · 变更扫描：${d.note || '跳过'}`);
    else if (d.ok) console.log('  ✓ 变更扫描（暂存新增行无新硬编码）');
    else {
      console.log(`  ✗ 变更扫描：发现 ${d.violations.length} 处新增硬编码`);
      for (const v of d.violations) console.log(`    - ${v.file}:${v.line} [${v.rule}] ${v.msg}\n        ${v.code}`);
      failed.push({ name: 'staged-diff', detail: '' });
    }
  }

  if (!failed.length) { console.log('✅ 规则检查通过'); return 0; }
  console.log('\n❌ 规则检查未通过：');
  for (const f of failed) if (f.detail) console.log(`\n【${f.name}】\n${f.detail}`);
  console.log('\n修复后重试；如确属个案可在新增行尾加 `// hardcode-guard: allow <原因>`（评审可见）。');
  return 1;
}

if (require.main === module) {
  try { process.exit(main()); }
  catch (e) { console.error('规则检查执行失败：' + (e && e.stack || e)); process.exit(2); }
}

module.exports = { main, checkStagedDiff, scanAddedLines };
