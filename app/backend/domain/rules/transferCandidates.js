'use strict';

/** 识别候选项目和已发类别，禁止从电力板块回落到同名建工项目。 */
function createClassifier(R, registry) {
  const spec = R.transferCandidates;
  const marker = new RegExp(R.transferBoards.powerMark);
  const patterns = Object.fromEntries(Object.entries(spec.patterns).map(([k, source]) => [k, new RegExp(source)]));
  const kinds = new Map(Object.values(spec.kinds).map(k => [k.label, new RegExp(k.pattern)]));
  const configured = spec.projects.map(p => ({
    key: p.key, label: p.label, like: new RegExp(p.pattern), powerOnly: !!p.powerOnly,
  }));
  const projects = [...configured];
  for (const book of registry.books) {
    const ids = [book.key, ...(book.projectKeys || [])];
    const existing = projects.find(p => ids.includes(p.key));
    if (existing) {
      existing.exclude = book.exclude || [];
      continue;
    }
    const terms = (book.keywords?.length ? book.keywords : [book.label]).map(k => String(k || '').trim()).filter(Boolean);
    if (!terms.length) continue;
    const escaped = terms.map(k => k.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'));
    projects.push({ key: book.key, label: book.label || book.key, like: new RegExp(escaped.join('|')),
      exclude: book.exclude || [], powerOnly: false });
  }
  function matches(text) {
    const value = String(text || '');
    const power = marker.test(value);
    return projects.filter(p => p.powerOnly === power && p.like.test(value) &&
      !(p.exclude || []).some(term => value.includes(term)));
  }
  function projectOf(text, onAmbiguous) {
    const hits = matches(text);
    if (hits.length > 1 && onAmbiguous) onAmbiguous(text);
    return hits.length === 1 ? hits[0] : null;
  }
  function kindOk(item, issued) {
    const pattern = kinds.get(item.kind);
    return !pattern || pattern.test(String(issued.kinds || '') + String(issued.contents || ''));
  }
  return { configured, projects, marker, matches, projectOf, kindOk, patterns, kinds: spec.kinds };
}

module.exports = { createClassifier };
