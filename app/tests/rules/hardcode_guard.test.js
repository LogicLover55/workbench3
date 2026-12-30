'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scanAddedLines } = require('../../tools/check_rules');

test('暂存扫描只拦业务新增行，保留实际行号与违规种类', () => {
  const diff = [
    '+++ b/app/backend/app/queries/example.js',
    '@@ -4,1 +4,4 @@',
    "-return status === 'closed';",
    "+if (status === 'closed') return;",
    "+const owner = 'sample-owner';",
    '+const pattern = /甲|乙/;',
    "+const options = ['甲', '乙', '丙'];",
  ].join('\n');
  const result = scanAddedLines(diff, ['sample-owner']);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations.map(v => [v.line, v.rule]), [
    [4, 'hardcode-status'], [5, 'hardcode-term'], [6, 'hardcode-regex'], [7, 'hardcode-list'],
  ]);
  assert.ok(scanAddedLines(diff.replace('app/queries', 'domain/rules'), ['sample-owner']).ok);
});
