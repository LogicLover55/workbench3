'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('规则层的静态依赖限于同目录 JS，不直接读取配置或引入 IO', () => {
  const dir = path.resolve(__dirname, '../../backend/domain/rules');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
  assert.ok(files.includes('status.js'));
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    for (const [, spec] of source.matchAll(/\brequire\s*\(\s*([^)]*)\)/g)) {
      assert.match(spec, /^['"]\.\/[\w-]+(?:\.js)?['"]$/, file + ' 引入了 ' + spec);
    }
    assert.doesNotMatch(source, /\b(?:fetch|import)\s*\(|\bprocess\.env\b/, file);
  }
});
