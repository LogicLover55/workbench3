'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RULE_FILES, TEMPLATE_NAMES, ROOT } = require('../../backend/app/config');
const manifest = require('../../config/rules-manifest.json');
const { render, OUT } = require('../../tools/gen_rules_doc');

test('规则总表与配置一致（更新配置后运行 npm run rules:doc）', () => {
  assert.equal(fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n'), render());
});

test('规则、模板和直接读取的 JSON 均登记一次，启动加载表与清单一致', () => {
  const disk = fs.readdirSync(path.join(ROOT, 'config'), { recursive: true })
    .map(file => file.split(path.sep).join('/'))
    .filter(file => file.endsWith('.json') && !['rules-manifest.json', 'voucher-templates/_schema.json'].includes(file));
  const listed = [...manifest.rules, ...manifest.templates, ...manifest.configs];
  assert.deepEqual(listed.map(r => r.file).sort(), disk.sort());
  const loaded = manifest.rules.filter(r => r.loader === 'config');
  assert.equal(new Set(manifest.rules.map(r => r.key)).size, manifest.rules.length);
  assert.deepEqual(Object.fromEntries(loaded.map(r => [r.key, r.file])), RULE_FILES);
  assert.deepEqual(manifest.templates.map(t => t.file).sort(), TEMPLATE_NAMES.map(t => 'voucher-templates/' + t + '.json').sort());
  for (const r of manifest.rules) {
    assert.ok(r.title && r.domain && r.note, r.file);
    // 公开版不包含私有回归文件，仍要求清单写明测试归属。
    if (!manifest.testExempt.includes(r.key)) assert.ok(Array.isArray(r.tests) && r.tests.length, r.file);
  }
});
