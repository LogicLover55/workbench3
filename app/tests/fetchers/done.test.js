'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const done = require('../../backend/fetchers/oa/done');
const store = require('../../backend/fetchers/oa/store');
const { ROWSIZE, MAX_PAGES } = done;

function rows(start, n = ROWSIZE) {
  return Array.from({ length: n }, (_, i) => {
    const id = (start + i).toString(16).padStart(32, '0');
    const cells = ['', '', 'example', '', '', '', '2026-01-01', '结束'];
    return '<tr kmss_href="?fdId=' + id + '">' + cells.map(v => '<td>' + v + '</td>').join('') + '</tr>';
  }).join('');
}

// 执行实际的页面表达式，只提供内存 fetch。没有浏览器、cookie、配置文件或真实 HTTP。
function options(pages, opt = {}) {
  const page = {
    async evaluate(expression) {
      const fetch = async url => {
        const num = Number(/pageno=(\d+)/.exec(url)[1]);
        const response = pages[num - 1];
        if (typeof response === 'object') return response;
        return { ok: true, text: () => response };
      };
      try { return { result: { value: await vm.runInNewContext(expression, { fetch }) } }; }
      catch { return { exceptionDetails: {}, result: {} }; }
    },
  };
  return { books: [], page, conc: 3, maxPages: pages.length, ...opt };
}

const first = rows(1);
const last = rows(2 * ROWSIZE + 1, 1);
const empty = '<table><tbody></tbody></table>';
const login = '<form name="loginForm"></form>';

test('完整翻页、跨页重叠、正常空末页和显式限页', async () => {
  const normal = await done.fetchDone(options([first, rows(ROWSIZE + 1), last]));
  assert.equal(normal.total, 2 * ROWSIZE + 1);
  const overlap = await done.fetchDone(options([first, rows(ROWSIZE, 2), empty]));
  assert.equal(overlap.total, ROWSIZE + 1);
  assert.equal(overlap.scanned, ROWSIZE + 2);
  assert.equal((await done.fetchDone(options([first, empty]))).total, ROWSIZE);
  assert.equal((await done.fetchDone(options([first])))._req, 1);
});

test('完整页面中仅有已办表头和空表体时可正常结束', async () => {
  const header = '<tr>' + '<th>field</th>'.repeat(8) + '</tr>';
  const full = '<!DOCTYPE html><html lang="zh"><head></head><body>\n' +
    '<table class="list"><thead>' + header + '</thead><tbody>\n</tbody></table>\n</body></html>';
  assert.equal((await done.fetchDone(options([first, full]))).total, ROWSIZE);
});

for (const [name, second] of [
  ['错误页附带空表', '<html><body><h1>OA Error</h1><table></table></body></html>'],
  ['部分行缺少 fdId', rows(ROWSIZE + 1, 1) + rows(ROWSIZE + 2, 1).replace('fdId=', 'broken=')],
  ['重复短页', rows(1, 10)],
]) {
  test('并发批次末尾拒绝覆盖旧快照 — ' + name, async t => {
    const write = t.mock.method(store, 'writeJsonGuarded', () => ({}));
    t.mock.method(store, 'logRun', () => {});
    await assert.rejects(done.run(options([first, second, last], { conc: 2 })), { code: 'PARSE_FAILED', message: /第2页/ });
    assert.equal(write.mock.callCount(), 0);
  });
}

test('首屏空表、登录页和 HTTP 非成功响应均拒绝覆盖', async () => {
  await assert.rejects(done.fetchDone(options([empty])), { code: 'PARSE_FAILED' });
  await assert.rejects(done.fetchDone(options([login])), { code: 'AUTH_EXPIRED' });
  const bad = { ok: false, status: 503, text: () => first };
  await assert.rejects(done.fetchDone(options([bad])), { code: 'PARSE_FAILED', message: /第1页/ });
});

test('第二页会话失效时记录失败，保留原快照', async t => {
  const write = t.mock.method(store, 'writeJsonGuarded', () => ({}));
  const log = t.mock.method(store, 'logRun', () => {});
  await assert.rejects(done.run(options([first, login, last])), { code: 'AUTH_EXPIRED', message: /第2页/ });
  assert.equal(write.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(log.mock.calls[0].arguments[0].status, 'fail');
});

for (const [name, second, rest = []] of [
  ['无响应', ''],
  ['未知页面', '<html>error</html>'],
  ['重复满页', first, [last]],
  ['行截断', rows(ROWSIZE + 1, 2).slice(0, -5)],
  ['缺状态列', last.replace('<td>结束</td>', '')],
  ['空页后仍有新记录', empty, [last]],
  ['短页后仍有新记录', rows(ROWSIZE + 1, 1), [last]],
]) {
  test('拒绝不完整列表并指出问题页号 — ' + name, async () => {
    await assert.rejects(done.fetchDone(options([first, second, ...rest])), { code: 'PARSE_FAILED', message: /第2页/ });
  });
}

test('默认上限恰好满页允许后接空表，超过上限时不返回截断的清单', async () => {
  const full = Array.from({ length: MAX_PAGES }, (_, i) => rows(i * ROWSIZE + 1));
  const opt = { maxPages: undefined };
  assert.equal((await done.fetchDone(options([...full, empty], opt))).total, MAX_PAGES * ROWSIZE);
  const extra = rows(MAX_PAGES * ROWSIZE + 1, 1);
  await assert.rejects(done.fetchDone(options([...full, extra], opt)), { code: 'PARSE_FAILED' });
});
