#!/usr/bin/env node
/* P0-5 NCC 凭证卡片补缺：按 pk 队列拉分录，断点续跑，只补缺不重拉
 * 用法：node ncc_cards_fill.js [book] [limit] [--all]
 *   例：node ncc_cards_fill.js proj_a 30
 *   book 留空 = 全部未归档账簿；limit 默认 30；--all = 不设上限
 * 输入：data/ncc_index_<book>.json（含 pk）
 * 输出：data/ncc_cards_cache.json（按 pk 存分录，幂等）
 */
const fs = require("fs");
const path = require("path");
const q = require("./ncc_query.js");
const core = require("./lib/core.cjs");

const D = path.join(__dirname, "data");
const CACHE = path.join(D, "ncc_cards_cache.json");
const rawBook = (process.argv[2] || "").trim();
const argBook = ["", "all", "ALL"].includes(rawBook) ? "" : rawBook;
const limit = process.argv.includes("--all") ? 99999 : (Number(process.argv[3]) || 30);
const CONC = 4;

const cache = core.readJsonSafe(CACHE, { version: 1, updatedAt: "", records: {} });
cache.records = cache.records || {};

function saveCache() {
  cache.updatedAt = core.nowLocal();
  return core.writeJsonGuarded(CACHE, cache, {
    label: "ncc_cards_cache.json",
    count: (o) => Object.keys((o && o.records) || {}).length,
    maxShrink: 0,
  });
}

(async () => {
  const t0 = Date.now();
  const books = (argBook ? [argBook] : q.books().map(b => b.key));
  const targets = [];
  for (const key of books) {
    const idx = core.readJsonSafe(path.join(D, `ncc_index_${key}.json`), null);
    if (!idx || !idx.vouchers) { console.log(`⚠ ${key} 无索引，先跑 ncc_pk_sync`); continue; }
    for (const v of idx.vouchers) {
      if (!v.pk) continue;
      const k = `${key}|${v.pk}`;
      if (cache.records[k]) continue;
      const year = Number(String(v.date || "").slice(0, 4)) || new Date().getFullYear();
      targets.push({ book: key, pk: v.pk, year, period: String(v.period).padStart(2, "0"), num: Number(v.num) });
    }
  }
  console.log(`待补卡片：${targets.length} 张（上限 ${limit}，并发 ${CONC}）`);
  const todo = targets.slice(0, limit);

  let ok = 0, fail = 0, drift = 0, req = 0;
  const errors = [];
  const worker = async () => {
    while (todo.length) {
      const t = todo.shift();
      try {
        const r = await q.voucherCards({ book: t.book, year: t.year, period: t.period, numStart: t.num, numEnd: t.num });
        req++;
        const v = (r.vouchers || [])[0];
        if (!v) throw new Error("卡片为空");
        if (v.pk && v.pk !== t.pk) {
          // 索引与卡片不一致：号在两次抓取之间被重排，按 pk 丢弃，等下次 sync
          drift++;
          errors.push(`${t.book} ${t.period}期${t.num}号：pk 不一致（期望 ${t.pk} 实得 ${v.pk}）`);
          continue;
        }
        cache.records[`${t.book}|${t.pk}`] = {
          pk: t.pk, book: t.book, year: t.year, period: t.period, num: t.num,
          date: v.date || "", explanation: v.explanation || "",
          totaldebit: v.totaldebit || "", lineCount: (v.lines || []).length,
          lines: v.lines || [], fetchedAt: core.nowLocal(),
        };
        ok++;
        if (ok % 10 === 0) { saveCache(); console.log(`  进度 ${ok}/${targets.length}`); }
      } catch (e) {
        fail++;
        errors.push(`${t.book} ${t.period}期${t.num}号：${String(e.message).slice(0, 120)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, worker));
  const w = saveCache();
  const ms = Date.now() - t0;
  core.logRun({ task: "ncc_cards_fill", status: fail ? "partial" : "ok", req, rows: ok, ms, msg: `fail=${fail} drift=${drift} total=${Object.keys(cache.records).length}` });
  console.log(`\n完成：成功 ${ok} / 失败 ${fail} / 号漂移 ${drift} · ${ms}ms`);
  console.log(`缓存已有 ${Object.keys(cache.records).length} 张卡片（backup=${!!w.backup}）`);
  if (errors.length) console.log("失败样例：\n- " + errors.slice(0, 8).join("\n- "));
  if (fail) process.exitCode = 1;
})().catch(e => {
  console.error("❌", e.message);
  core.logRun({ task: "ncc_cards_fill", status: "fail", code: e.code || "", msg: String(e.message).slice(0, 500) });
  process.exit(1);
});
