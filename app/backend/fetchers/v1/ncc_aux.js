#!/usr/bin/env node
// NCC 辅助余额表拉取（只读）：职工借款按人员、应付账款按客商
// 依赖 data/balance_<book>.json 里的科目 PK；输出 data/aux_<book>.json
const fs = require("fs");
const path = require("path");
const client = require("../../../vendor/skills/ncc-voucher-entry/ncc_api/client.js");
const core = require("./lib/core.cjs");   // P0：空结果熔断 / 守卫写

const D = path.join(__dirname, "data");
const n = (s) => { const x = Number(String(s == null ? "" : s).replace(/,/g, "")); return isFinite(x) ? x : 0; };
const pad = (x) => String(x).padStart(2, "0");
const nowLocal = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// 客商简称：去掉行政区前缀与公司后缀，保留识别度最高的核心词
const PREFIX = /^(示例省?|示例市?|济南市?|示例省?|宁波市?|松岭县?|上海市?|北京市?|广东省?|深圳市?|江苏省?|南京市?|湖北省?|武汉市?|四川省?|成都市?|陕西省?|西安市?|山东省?|青岛市?|安徽省?|合肥市?)/;
const SUFFIX = /(有限责任公司|股份有限公司|有限公司|集团有限公司|集团|分公司|服务部|经营部|批发部|商行|工程处|合作社)$/;
function shortName(full) {
  let s = String(full || "").trim();
  if (!s) return "";
  s = s.replace(/^中国/, "");
  s = s.replace(PREFIX, "");
  // 常见行业缩写
  s = s.replace(/财产保险股份有限公司/, "财险")
       .replace(/财产保险/, "财险")
       .replace(/国际工程咨询/, "工程咨询")
       .replace(/电力建设工程/, "电力建设")
       .replace(/建筑工程/, "建筑")
       .replace(/安装工程/, "安装")
       .replace(/物资租赁/, "物资租赁")
       .replace(/机械设备租赁/, "机械租赁")
       .replace(/认证服务/, "认证")
       .replace(/供应链/, "供应链");
  s = s.replace(SUFFIX, "");
  // 保留前 10 个字，过长时截断
  if (s.length > 10) s = s.slice(0, 10);
  return s || String(full).slice(0, 10);
}

function payload(bpk, pks, auxType, auxCode, year, month, asOf) {
  return {
    pk_glorgbooks: [bpk], pk_orgs: [], multiBusi: false, multliabcenter: false,
    pk_liabilitycenter: [], useSubjVersion: false,
    subjVersion: asOf,
    qryObjs: [
      { name: "会计科目", pk_checktype: "会计科目", pk_checkvalue: pks.join(","), headEle: "N", accEle: "N", includeSub: "N" },
      { name: auxType, pk_checktype: auxCode, pk_checkvalue: "", headEle: "N", accEle: "N", includeSub: "N" },
    ],
    selectionState: "true",
    beginyear: year, beginperiod: month, endyear: year, endperiod: month,
    begindate: `${year}-${month}-01`, enddate: `${asOf} 23:59:59`,
    includeUnTallyed: "Y", includeError: "Y", includeTransfer: "Y", includeReClassify: "N",
    pk_currtype: "本币", currTypeName: "本币", return_currtype: "1",
    balanceDirection: "-1", balanceRangeFrom: "", balanceRangeTo: "",
    ckShowZeroAmount: false, ckNotShowZeroOccurZeroBalance: false,
    rbCorpJun: "N", qryObjPlusCorp: "false", cbCorpSubjDspBase: false, cbQryByCorpAss: false,
    startlvl: "1", endlvl: "1", isleave: "Y", isoutacc: "N", mutibook: "N",
    showzerobalanceoccur: "Y", currplusacc: "Y", sumbysubjtype: "N", twowaybalance: "N", istree: "Y",
    appcode: "20023055", index: "", pk_fccurrtype: "", fcrate: "",
  };
}

const rowsOf = (r) => ((r.data && r.data.data) || []).reduce((a, b) => a.concat(b.pagedata || []), []);

async function pull(book, asOf) {
  const subjects = require("../../app/config").load().rules.financeBoard;
  const bf = path.join(D, `balance_${book}.json`);
  if (!fs.existsSync(bf)) throw new Error(`缺余额表 ${path.basename(bf)}，请先拉科目余额表`);
  const bal = JSON.parse(fs.readFileSync(bf, "utf-8"));
  const rows = bal.rows || [];
  const year = String(bal.year || asOf.slice(0, 4));
  const month = String(bal.month || asOf.slice(5, 7));
  const bpk = (rows[0] || {}).pk_accountingbook;
  if (!bpk) throw new Error("余额表缺 pk_accountingbook");

  const pkOf = (code) => {
    const r = rows.find((x) => String(x.acccode) === code);
    return r && r.link ? r.link.pk_accasoa : null;
  };
  const leaf = (prefix, nameLike) => rows
    .filter((r) => String(r.acccode || "").startsWith(prefix) && String(r.accname || "").includes(nameLike))
    .map((r) => r.link && r.link.pk_accasoa)
    .filter(Boolean);

  const out = { book, label: bal.label, asOf, year, month, pulledAt: nowLocal(), staff: [], ap: [], apCredit: 0, errors: [] };

  // 职工借款 ← 人员档案
  try {
    const pks = [pkOf(subjects.staffLoan)].filter(Boolean);
    if (!pks.length) throw new Error("未找到 " + subjects.staffLoan + " 科目 PK");
    const r = await client.post("/nccloud/gl/accountrep/assbalancequery.do",
      JSON.stringify(payload(bpk, pks, "人员档案", "ID0016", year, month, asOf)),
      { busiaction: "辅助余额表-查询", appcode: "20023055", tabid: "" });
    if (r.__err) throw new Error(r.__err);
    if (r.error) throw new Error(r.error.message || JSON.stringify(r.error));
    const list = rowsOf(r).filter((x) => x.accsubjcode && x.checkvaluename1);
    out.staff = list.map((x) => ({
      name: x.checkvaluename1,
      subject: x.accsubjname || "其他应收款\\职工借款",
      init: n(x.initlocamount),
      debit: n(x.debitlocamount),
      credit: n(x.creditlocamount),
      end: n(x.endlocamount),
      dir: x.endorients || "",
    })).filter((x) => Math.abs(x.end) > 0.005 || x.debit > 0.005 || x.credit > 0.005)
      .sort((a, b) => Math.abs(b.end) - Math.abs(a.end));
  } catch (e) { out.errors.push("职工借款辅助余额: " + e.message); }

  // 应付账款明细 ← 客商
  try {
    const pks = subjects.apDetailCodes.map(pkOf).filter(Boolean);
    if (!pks.length) throw new Error("未找到 " + subjects.apMain + " 明细科目 PK");
    const r = await client.post("/nccloud/gl/accountrep/assbalancequery.do",
      JSON.stringify(payload(bpk, pks, "客商", "ID0017", year, month, asOf)),
      { busiaction: "辅助余额表-查询", appcode: "20023055", tabid: "" });
    if (r.__err) throw new Error(r.__err);
    if (r.error) throw new Error(r.error.message || JSON.stringify(r.error));
    const list = rowsOf(r).filter((x) => x.accsubjcode && x.checkvaluename1);
    const ap = [];
    let credit = 0;
    for (const x of list) {
      const amt = n(x.endlocamount);
      if (x.endorients === "借" && amt > 0.005) {
        ap.push({
          name: x.checkvaluename1,
          short: shortName(x.checkvaluename1),
          subject: (x.accsubjname || "").split("\\").slice(-1)[0] || "",
          subjectCode: x.accsubjcode,
          end: amt,
          init: n(x.initlocamount),
          debit: n(x.debitlocamount),
        });
      } else if (x.endorients === "贷") {
        credit += amt;
      }
    }
    out.ap = ap.sort((a, b) => b.end - a.end);
    out.apCredit = Number(credit.toFixed(2));
    out.apGross = Number(ap.reduce((s, x) => s + x.end, 0).toFixed(2));
  } catch (e) { out.errors.push("应付账款辅助余额: " + e.message); }

  if (!out.staff.length && !out.ap.length && out.errors.length)
    throw new core.ExtError("EMPTY_UNEXPECTED", `辅助余额 ${book} 两项均失败/0 行，拒绝覆盖：${out.errors.join(" | ").slice(0, 200)}`);

  const w = core.writeJsonGuarded(path.join(D, `aux_${book}.json`), out, {
    label: `aux_${book}.json`,
    count: (o) => ((o && o.staff) || []).length + ((o && o.ap) || []).length,
  });
  core.logRun({ task: "ncc_aux", status: "ok", rows: out.staff.length + out.ap.length, msg: `backup=${w.backup || "-"}` });
  return out;
}

if (require.main === module) {
  const book = process.argv[2] || require("../../domain/rules/bookScope").defaultBook(require("../../app/config").load().books);
  if (!book) throw new Error("未配置可用账簿");
  const asOf = process.argv[3] || new Date().toISOString().slice(0, 10);
  pull(book, asOf).then((r) => {
    console.log(`✅ ${r.label || book} 辅助余额 @${r.asOf}`);
    console.log(`   职工借款 ${r.staff.length} 人，合计 ${r.staff.reduce((s, x) => s + x.end, 0).toFixed(2)}`);
    console.log(`   应付借方 ${r.ap.length} 户，合计 ${r.apGross}（贷方 ${r.apCredit}）`);
    if (r.errors.length) console.log("   ⚠️", r.errors.join(" | "));
  }).catch((e) => { console.error("❌", e.message); process.exit(1); });
}

module.exports = { pull, shortName, auxOf, auxOfList };

// 从凭证卡片分录行提取辅助核算（业务辅助，排除现金流量）
// 实测结构：
//  [0]  嵌套数组 [uuid, checktype, code, 类型名, pk, 编码, 名称, ...]（最可靠，可含多项）
//  [8]  格式化串「【人员档案：示例人员A】」（布局漂移时可能是 PK，需校验形状）
//  [35] 格式化串「【1121/购买商品、接受劳务支付的现金：450.00】」——现金流量项目，必须排除
//  [12] 对象 {pk_cashflow_main:{display:...}}——现金流量项目，非辅助核算
// 返回数组：一个科目有多个辅助核算时各项独立（前端每项一行）
function auxOfList(line) {
  const out = [];
  try {
    if (!line) return out;
    // 现金流量项目特征：串为「编码/名称：金额」或名称以 支付/收到/收回…现金 结尾，或含"现金流"
    const isCashItem = (s) => {
      const t = String(s || "").trim();
      if (!t) return false;
      if (/现金流/.test(t)) return true;
      if (/^\d+\//.test(t) && /：[\d,.]+\s*$/.test(t)) return true;   // 1121/购买商品…：450.00
      if (/(支付|收到|收回|购建).*现金/.test(t)) return true;
      return false;
    };
    const isPk = (s) => /^[0-9A-Z]{15,}$/.test(String(s || ""));

    // 1) [0] 嵌套数组（标准位置，可多项）
    const g = line[0];
    if (Array.isArray(g) && g.length) {
      for (const a of g) {
        if (!Array.isArray(a)) continue;
        const type = a[3] || "", name = a[6] || a[5] || "";
        if (!name || isPk(name)) continue;
        if (isCashItem(type) || isCashItem(name)) continue;
        out.push(type ? type + "：" + name : String(name));
      }
    }
    if (out.length) return out;

    // 2) [8] 格式化串（单个）
    const fmt = (s) => {
      const t = typeof s === "string" ? s.trim() : (Array.isArray(s) && typeof s[0] === "string" ? s[0].trim() : "");
      if (!/^【.+】$/.test(t)) return "";
      const inner = t.replace(/^【|】$/g, "");
      if (isCashItem(inner)) return "";
      return inner;
    };
    const f = fmt(line[8]);
    if (f) return [f];

    // 3) 兜底扫描【】串（仍要排除现金流量格式）
    for (const x of line) {
      const v = fmt(x);
      if (v) return [v];
    }
  } catch (e) {}
  return out;
}

// 兼容旧调用：返回拼接串
function auxOf(line) {
  return auxOfList(line).join("；");
}
