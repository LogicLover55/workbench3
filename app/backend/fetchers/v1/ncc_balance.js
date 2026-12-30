#!/usr/bin/env node
// NCC 科目余额表拉取（工作台专用，只读；输出到 workbench/data/balance_<book>.json）
// 日常口径：默认拉「当前月 + 截止今天」，不是季末/月末报表口径
const fs = require("fs");
const path = require("path");
const client = require("../../../vendor/skills/ncc-voucher-entry/ncc_api/client.js");
const q = require("./ncc_query.js");
const { snapshotBook } = require("../../domain/rules/bookScope");
const core = require("./lib/core.cjs");   // P0：业务错误识别 / 空结果熔断 / 守卫写

const LASTDAY = { "01": 31, "02": 28, "03": 31, "04": 30, "05": 31, "06": 30, "07": 31, "08": 31, "09": 30, "10": 31, "11": 30, "12": 31 };
const pad = (x) => String(x).padStart(2, "0");
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const nowLocal = () => { const d = new Date(); return `${today()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function buildParam(bpk, year, m, endDate) {
  const last = `${year}-${m}-${LASTDAY[m]} 23:59:59`;
  const busiParamJson = JSON.stringify({
    pk_accountingbook: [bpk], pk_unit: [], pk_liabilitycenter: [],
    multbusi: false, multliabcenter: false, usesubjversion: "N", versiondate: null,
    startlvl: "1", endlvl: "5", isleave: "N", isoutacc: "N",
    startyear: year, endyear: year, startperiod: m, endperiod: m,
    startdate: `${year}-${m}-01`, enddate: endDate || last,
    includeuntally: "Y", includeerror: "Y", includeplcf: "Y", includerc: "N",
    pk_currtype: "本币", returncurr: "1", mutibook: "N",
    showzerooccur: "N", showzerobalanceoccur: "Y", currplusacc: "Y", sumbysubjtype: "N",
    balanceori: "-1", twowaybalance: "Y", querybyperiod: "true",
    pk_accasoa: [], pk_fccurrtype: "", fcrate: "",
  });
  return { busiParamJson };
}

(async () => {
  const now = new Date();
  const b = snapshotBook(require("../../app/config").load().books, q.books(), process.argv[2]);
  const year = process.argv[3] || String(now.getFullYear());
  const m = process.argv[4] || pad(now.getMonth() + 1);
  // 当月取今天，历史月取月末
  const isCurrent = Number(year) === now.getFullYear() && Number(m) === now.getMonth() + 1;
  const asOf = isCurrent ? today() : `${year}-${m}-${LASTDAY[m]}`;
  const endDate = `${asOf} 23:59:59`;

  const p = buildParam(b.pk, year, m, endDate);
  const r = await client.post("/nccloud/gl/accountrep/accbalquery.do", p.busiParamJson,
    { busiaction: "科目余额表-查询", appcode: "20023005", tabid: "" });
  if (r.__err) throw new Error(r.__err);
  if (r.error) throw new Error("业务错误: " + (r.error.message || JSON.stringify(r.error)).slice(0, 300));
  const rows = (r.data && (r.data.data || r.data.rows)) || [];
  if (!rows.length) throw new core.ExtError("EMPTY_UNEXPECTED", `科目余额表 ${b.label} ${year}-${m} 返回 0 行，拒绝覆盖`);
  const out = {
    book: b.key, label: b.label, year, month: m, asOf,
    pulledAt: nowLocal(),
    count: rows.length, rows,
  };
  // 2026-12-21 用户裁决：取消「较上次缩水超 50% 拒绝覆盖」——历史月余额本来就可能比上次快照少科目
  // （松岭 05、竹溪 09 曾被拦），余额表只需「0 行拒绝覆盖」防接口异常；拉最新即覆盖（仍留备份）。
  const w = core.writeJsonGuarded(path.join(__dirname, "data", `balance_${b.key}.json`), out, { label: `balance_${b.key}.json`, maxShrink: 0 });
  core.logRun({ task: "ncc_balance", status: "ok", rows: rows.length, msg: `backup=${w.backup || "-"}` });
  console.log(`✅ ${b.label} ${year}-${m}（截止 ${asOf}）共 ${rows.length} 行`);

  // 顺手刷新辅助余额（职工借款按人、应付账款按客商）
  try {
    const aux = require("./ncc_aux.js");
    const a = await aux.pull(b.key, asOf);
    console.log(`✅ 辅助余额：职工借款 ${a.staff.length} 人 / 应付借方 ${a.ap.length} 户`);
    if (a.errors && a.errors.length) console.log("⚠️", a.errors.join(" | "));
  } catch (e) {
    console.log("⚠️ 辅助余额拉取失败:", e.message);
  }
})().catch((e) => {
  core.logRun({ task: "ncc_balance", status: "fail", code: (e && e.code) || "", msg: String(e.message || e).slice(0, 500) });
  console.error("❌", e.message);
  process.exit(1);
});
