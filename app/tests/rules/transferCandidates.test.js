'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('../../backend/app/config');
const { createClassifier } = require('../../backend/domain/rules/transferCandidates');
const candidates = require('../../backend/domain/transferCandidates');

test('转账候选区分同名主体，账簿别名不重复加入，排除冲突项目', () => {
  const { projectOf, projects } = candidates;
  assert.equal(projectOf('竹溪').key, 'proj_b');
  assert.equal(projectOf('【电力】竹溪').key, 'proj_bdl');
  assert.equal(projectOf('[电力]竹溪').key, 'proj_bdl');
  assert.equal(projectOf('[电力]松岭'), null);
  assert.equal(projectOf('松岭和梅园'), null);
  assert.equal(projectOf('枫林旗泽林43MW').key, 'proj_e43');
  assert.equal(projectOf('枫林490MW'), null);
  assert.equal(projectOf('枫林43MW和490MW'), null);
  assert.equal(projects().some(p => p.key === 'proj_d'), false);
});

test('新账簿关键词按字面匹配，不把符号当正则，排除词优先', () => {
  const { books, rules } = load();
  const classifier = createClassifier(rules, { books: [...books.books,
    { key: 'demo', keywords: ['a.b(+1)'], exclude: ['skip'] }] });
  assert.equal(classifier.projectOf('a.b(+1)').key, 'demo');
  assert.equal(classifier.projectOf('axb1'), null);
  assert.equal(classifier.projectOf('a.b(+1) skip'), null);
  assert.equal(classifier.projectOf('[电力]a.b(+1)'), null);
});

test('同一份候选规则用于源表和已发台账，类别或项目冲突不能判已发', () => {
  const cfg = structuredClone(load());
  const spec = cfg.rules.transferCandidates;
  spec.projects[0].pattern = 'Origin';
  spec.kinds.travel.pattern = 'Journey';
  const input = {
    cfg, done: { rows: [{ docNo: 'XCCLRZBX-1', createTime: '2026-10-05' }] },
    xccByDoc: { 'XCCLRZBX-1': { file: 'demo', rows: [
      { unit: 'Origin', total: 12 }, { unit: 'Origin 梅园', total: 12 }, { unit: '松岭', total: 10 },
    ] } },
    issued: [
      { docNo: 'wrong-kind', signUnit: 'Origin', contents: '10月差旅', amount: 12 },
      { docNo: 'wrong-project', signUnit: '梅园', contents: '10月Journey', amount: 12 },
      { docNo: 'match', signUnit: 'Origin', contents: '10月Journey', amount: 12 },
    ],
  };
  const { out } = candidates.computeCandidates(input);
  assert.equal(out.items.length, 1);
  assert.equal(out.problems.length, 1);
  assert.equal(out.items[0].alreadyIssued.docNo, 'match');
  assert.equal(out.items[0].alreadyIssued.mode, 'exact');
});
