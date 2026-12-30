'use strict';
// 规则总表生成器：读 config/rules-manifest.json + 各规则文件的 version/note/decision，
// 生成 docs/规则总表.md。tests/rules/manifest.test.js 校验该文档与当前配置同步。
// 用法：node tools/gen_rules_doc.js [--write]
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..');
const CFG = path.join(APP, 'config');
const MANIFEST = path.join(CFG, 'rules-manifest.json');
const OUT = path.join(APP, 'docs', '规则总表.md');

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const cell = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const clip = (s, n = 140) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

function describe(file) {
  const j = readJson(path.join(CFG, file));
  const parts = [];
  if (j.version) parts.push(`version=${j.version}`);
  const text = j.decision || j.note || j._source || '';
  if (text) parts.push(clip(text));
  return { version: j.version || '', text: parts.join(' · ') };
}

function render() {
  const m = readJson(MANIFEST);
  const L = [];
  L.push('# 规则总表（自动生成）');
  L.push('');
  L.push(`> 由 \`tools/gen_rules_doc.js\` 根据 \`config/rules-manifest.json\` 生成（manifest ${m.version}，${m.generated}），请勿手改；新增/调整配置后重新生成。`);
  L.push('> 加载方式：**config** = 由 `backend/app/config.js#RULE_FILES` 启动期加载并校验；**direct** = 由 usedBy 模块直接读盘。');
  L.push('');
  const domains = [];
  for (const r of m.rules) if (!domains.includes(r.domain)) domains.push(r.domain);
  L.push(`## 一、规则文件（${m.rules.length} 个，按域）`);
  L.push('');
  for (const d of domains) {
    const rows = m.rules.filter(r => r.domain === d);
    L.push(`### ${d}（${rows.length}）`);
    L.push('');
    L.push('| key | 文件 | 标题 | 加载 | 说明 / 裁决 | 关联测试 |');
    L.push('|---|---|---|---|---|---|');
    for (const r of rows) {
      const info = describe(r.file);
      const note = [r.note, info.text].filter(Boolean).join('；');
      const tests = (r.tests || []).map(t => '`' + t + '`').join(' ');
      const loader = r.loader === 'config' ? 'config' : 'direct';
      L.push(`| \`${r.key}\` | \`config/${r.file}\` | ${cell(r.title)} | ${loader} | ${cell(note)} | ${tests || '—'} |`);
    }
    L.push('');
  }
  const directRules = m.rules.filter(r => r.loader === 'direct');
  if (directRules.length) {
    L.push('**直读规则文件的使用方：**');
    L.push('');
    for (const r of directRules) L.push(`- \`config/${r.file}\` → ${(r.usedBy || []).map(u => '`' + u + '`').join('、')}`);
    L.push('');
  }
  L.push(`## 二、凭证模板（${m.templates.length} 个）`);
  L.push('');
  L.push('| key | 文件 | 标题 | 说明 |');
  L.push('|---|---|---|---|');
  for (const t of m.templates) {
    const info = describe(t.file);
    L.push(`| \`${t.key}\` | \`config/${t.file}\` | ${cell(t.title)} | ${cell([t.note, info.text].filter(Boolean).join('；'))} |`);
  }
  L.push('');
  L.push(`## 三、其他配置（${m.configs.length} 个）`);
  L.push('');
  L.push('| key | 文件 | 标题 | 加载 | 说明 | 使用方 / 测试 |');
  L.push('|---|---|---|---|---|---|');
  for (const c of m.configs) {
    const info = describe(c.file);
    const note = [c.note, info.text].filter(Boolean).join('；');
    const users = [...(c.usedBy || []), ...(c.tests || [])].map(x => '`' + x + '`').join(' ');
    L.push(`| \`${c.key}\` | \`config/${c.file}\` | ${cell(c.title)} | ${c.loader === 'config' ? 'config' : 'direct'} | ${cell(note)} | ${users || '—'} |`);
  }
  L.push('');
  return L.join('\n');
}

if (require.main === module) {
  const md = render();
  if (process.argv.includes('--write')) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, md, 'utf8');
    console.log('已写入 ' + OUT);
  } else {
    process.stdout.write(md);
  }
}

module.exports = { render, OUT };
