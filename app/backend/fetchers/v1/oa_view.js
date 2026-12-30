// OA 已办结流程 × NCC 记账状态：分类、匹配、手工判定、凭证草稿（含合并）
const fs = require("fs");
const path = require("path");
const VPK = require("./lib/vpk.cjs");       // 凭证 PK 引用：号只是 PK 的当前显示名

const D = path.join(__dirname, "data");
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(D, f), "utf-8")); } catch (e) { return d; } };
const write = (f, o) => fs.writeFileSync(path.join(D, f), JSON.stringify(o, null, 1), "utf-8");
const norm = (s) => String(s || "").toUpperCase().replace(/^ERP-/, "").trim();
const BOOKS = read("books.json", { books: [] }).books.filter(b => !b.archived);
// 台账匹配开关（2026-10-26 预留）：工作台完全接管后设为 false，
// 关闭后不再比对报销台账/合同结算台账，OA 单据直接按科目口径匹配 NCC 并生成凭证
const APP = read("app.json", {});
const LEDGER_MATCH = APP.oaLedgerMatch !== false;

// 11 类流程：判定顺序即优先级（经办人甲最先，避免被"报销/公章"截走）
// subjectTiers：NCC 凭证科目口径（2026-10-26 用户定），数组顺序 = 匹配优先级，命中即停；
//               有该口径时完全不看科目外的凭证；账簿无科目索引时降级为金额+日期并标记未校验
// noMatchTest：该类中命中此正则的单据不匹配凭证号、不显示判定（资金计划 / 外经证）
// manualOnly：不自动匹配（凭证号由用户手填），仍参与手工校验
// amtFirst：前端金额列提前到主题列之前
const CATS = [
  { key: "operator_a",   name: "经办人甲",              test: /经办人甲/, noStatus: true, amtFirst: true },
  { key: "report",      name: "报销流程",            test: /报销|携程/,
    subjectTiers: [["外埠存款"], ["职工借款"], ["内部往来"]] },
  { key: "loan",        name: "借款",                test: /借款/, cols: ["person"],
    subjectTiers: [["内部往来"], ["职工借款", "外埠存款"]] },
  { key: "receipt",     name: "收工程款",            test: /(内部资金转[帐账]|资金转[帐账]|转账通知单|转帐通知单)/, pre: /(工程款|收款|回款)/,
    subjectTiers: [["内部往来"], ["职工借款", "外埠存款"]], manualOnly: true },
  { key: "transfer",    name: "内部资金转账",        test: /(内部资金转[帐账]|资金转[帐账]|转[帐账]通知单)/,
    subjectTiers: [["内部往来"]] },
  { key: "review",      name: "合同评审流程",        test: /评审/, noStatus: true, cols: ["supplier"] },
  { key: "subcontract", name: "分包结算",            test: /分包|机械设备租赁结算|机械租赁结算/,
    subjectTiers: [["合同履约成本"]] },
  { key: "payment",     name: "付款",                test: /付款|资金计划/,
    subjectTiers: [["内部往来"]], noMatchTest: /资金计划/ },
  { key: "settle",      name: "材料采购",            test: /结算|采购合同|主材|辅材|小型机具/,
    subjectTiers: [["原材料"], ["合同履约成本"]] },
  { key: "invoice",     name: "开票",                test: /开票|外经证/,
    subjectTiers: [["应收账款"]], noMatchTest: /外经证/ },
  { key: "other",       name: "其他",                test: null, noStatus: true },
];
// 状态机（2026-10-22 起）：仅三种主状态 + ignored（用户主动忽略，排序置底）
//   unposted      未记账（默认，含"未匹配台账"——无参考凭证）
//   manual_posted 已记账·手动匹配（用户在凭证号列填写，normalizeVoucher 归一）
//   auto_posted   已记账·自动匹配（后期启用系统匹配后才产生；当前不自动判定）
// 台账/NCC 金额匹配结果只作为 suggestVoucher（参考提示），不改变状态
const STATUS_ORDER = { unposted: 0, manual_posted: 1, auto_posted: 2, ignored: 3 };
const CO_RE = /([\u4e00-\u9fa5]{2,10}(?:有限公司|有限责任公司|股份有限公司|经营部|服务部|工程处|合作社|集团|厂|店|中心))/;
const CO_FALLBACK = /(公司|厂|店|中心|院|所|集团|商行|经营部|服务部|合作社|工程处|项目部)/;

function categoryOf(title, docNo) {
  // 不展示：报销汇总单、招标/议标、调令、车辆保养、公出、档案申请、外租/使用车辆、KHHSQ 系列、总包计量（对甲产值）
  if (/汇总单|招标|议标|招（议）标|招\(议\)标|调令|保养|公出|档案|外租车辆|车辆使用申请|总包合同计量结算|对甲产值/.test(title)) return null;
  if (/^KHHSQ/i.test(String(docNo || ""))) return null;
  if (/经办人甲/.test(title)) return "operator_a";
  if (/公章/.test(title)) return "other";
  if (/(内部资金转[帐账]|资金转[帐账]|转[帐账]通知单)/.test(title))
    return /(工程款|收款|回款)/.test(title) ? "receipt" : "transfer";
  if (/报销|携程/.test(title)) return "report";
  if (/借款|备用金补足|补足表/.test(title)) return "loan";   // 备用金补足归借款
  if (/(评审|招标|议标)/.test(title)) return "review";
  if (/(付款|资金计划)/.test(title)) return "payment";
  if (/分包/.test(title)) return /(结算|进度款)/.test(title) ? "subcontract" : "review";  // 分包合同本身归评审
  // 机械租赁结算单统一归「分包结算」（2026-10-26 用户定，勿再落到材料采购）
  if (/机械(设备)?租赁结算/.test(title) || /^ERP-SBZLJS/i.test(String(docNo || ""))) return "subcontract";
  // 周转材料结算单统一归「分包结算」（2026-12-21 用户定：ERP-ID0060 应进分包结算）
  if (/周转材料.*结算/.test(title) || /^ERP-ZZCLJSD/i.test(String(docNo || ""))) return "subcontract";
  if (/(结算|采购合同|主材|辅材|小型机具)/.test(title)) return "settle";
  if (/开票|外经证/.test(title)) return "invoice";
  return "other";
}

// 凭证号归一：9-33 / 9期33 / 09期33号 / 09-33 → 09期33号
// 凭证号归一：支持单号（9-33）与多号（9-33,10-5 / 9-33 10-5 / 9-33、10-5，拆分支付一个流程对多凭证）
function normalizeVoucher(v) {
  const parts = String(v || "").split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const s of parts) {
    let m = s.match(/^(\d{1,2})[期\-—.](\d{1,4})号?$/);
    if (m) { out.push(String(m[1]).padStart(2, "0") + "期" + Number(m[2]) + "号"); continue; }
    m = s.match(/^(\d{1,2})-(\d{1,4})$/);
    if (m) { out.push(String(m[1]).padStart(2, "0") + "期" + Number(m[2]) + "号"); continue; }
    out.push(s);
  }
  return out.join("、");
}
// 拆出多个凭证号
function splitVnos(v) {
  return String(v || "").split("、").map(s => s.trim()).filter(Boolean);
}
// 从「09期33号」解析期与号
function parseVno(v) {
  const m = String(v || "").match(/^(\d{1,2})期(\d{1,4})号$/);
  return m ? { period: m[1].padStart(2, "0"), num: Number(m[2]) } : null;
}

// 项目名匹配：账簿关键词 / 账簿项目名
function projectMatch(name) {
  const s = String(name || "").trim();
  if (!s) return null;
  for (const b of BOOKS) {
    const kws = (b.keywords && b.keywords.length ? b.keywords : [b.label]);
    if (kws.some(k => s.includes(k))) return b.key;
    if (b.project && (s.includes(b.project) || b.project.includes(s))) return b.key;
  }
  return null;
}

// 项目归属：标题 → 填制单位 → 往来单位（填制单位为「示例建工二分公司/机关」时用后者）
function projectOf(title, fdId, units) {
  const byTitle = projectMatch(title);
  if (byTitle) return byTitle;
  const u = (units || {})[fdId] || {};
  const byFill = projectMatch(u.fill);
  if (byFill) return byFill;
  const byPeer = projectMatch(u.peer);
  if (byPeer) return byPeer;
  return "其他";
}

// 从标题提取客商：优先正则抓公司全名，其次按段兜底
function supplierOf(title) {
  const t = String(title || "");
  const m = t.match(CO_RE);
  if (m) {
    let nm = m[1].replace(/^['"【（(]+|['"】）)]+$/g, "");
    // 去掉紧贴在客商前的单据类型残字（如「…租赁结算单示例公司…」截出的「单宁波…」）
    while (/^[单表算结请审报清]/.test(nm) && nm.length > 6) nm = nm.slice(1);
    if (!/示例建工|示例电力建设|第二分公司/.test(nm)) return nm;
  }
  const segs = t.split(/[-—_]/).map(s => s.trim()).filter(Boolean);
  for (const s of segs) {
    if (!CO_FALLBACK.test(s)) continue;
    if (/示例建工|示例电力建设|第二分公司|未确定|未确认/.test(s)) continue;
    if (s.length > 24) continue;
    return s;
  }
  return "";
}

// P1 读切换：单据主档/台账镜像走 DB（db/read.js 注入 useDB）；overrides/units/form 等人工与快照层仍走 JSON
let DB = null;
function useDB(m) { DB = m; }
const oaDoneRead = () => DB ? DB.oaDone() : read("oa_done.json", { rows: [] });

function indexes() {
  const reim = DB ? DB.reim() : read("reim.json", []);
  const contract = DB ? DB.contract() : read("contract.json", []);
  const reimIdx = {}, conIdx = {};
  for (const d of reim) reimIdx[norm(d.docNo)] = d;
  for (const c of contract) conIdx[norm(c.docNo)] = c;
  return { reim, contract, reimIdx, conIdx };
}

function amountFromTitle(t) {
  const m = String(t || "").match(/([\d,]+(?:\.\d+)?)\s*元/);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

// ---------- NCC 凭证科目口径（2026-10-26 起匹配必须过科目） ----------
// 数据来源 data/ncc_subjects_<book>.json（node sync_subjects.js <book> 生成，240 张/松岭）
// P1 读切换：server 启动时可注入 DB 版 loader（ncc_voucher_line 实时算），注入后文件读取仅作回落
let SUBJECT_LOADER = null;
function setSubjectLoader(fn) { SUBJECT_LOADER = fn; }
function subjectsIndexOf(book) {
  if (SUBJECT_LOADER) {
    try {
      const m = SUBJECT_LOADER(book);
      if (m && Object.keys(m).length) return m;
    } catch (e) { /* DB 失败回落文件 */ }
  }
  try {
    const j = JSON.parse(fs.readFileSync(path.join(D, `ncc_subjects_${book}.json`), "utf-8"));
    const m = {};
    for (const [k, v] of Object.entries(j.vouchers || {})) m[k] = (v && v.subjects) || [];
    return Object.keys(m).length ? m : null;
  } catch (e) { return null; }
}
const subjKeyOf = (v) => `${String(v.period).padStart(2, "0")}-${Number(v.num)}`;
const tierHit = (subs, tier) => (subs || []).some(s => tier.some(k => s.includes(k)));
// 邻号候选：凭证重排幅度通常很小，在给定凭证号前后 span 个号内取同期的凭证（近的排前）
function neighborVouchers(idx, vno, span) {
  const p = parseVno(vno);
  if (!p) return [];
  return idx
    .filter(v => String(v.period).padStart(2, "0") === p.period && v.num != null)
    .filter(v => Math.abs(Number(v.num) - p.num) <= span)
    .sort((a, b) => Math.abs(Number(a.num) - p.num) - Math.abs(Number(b.num) - p.num));
}
// 候选：金额相等 + 日期邻近（near 已按 gap 升序），按科目层级优先级短路，命中即停
function pickCand(near, subjIdx, amount, tiers) {
  const eq = v => Math.abs(Number(v.totaldebit) - amount) < 0.02;
  if (subjIdx && tiers && tiers.length) {
    for (const tier of tiers) {
      const pool = near.filter(v => eq(v) && tierHit(subjIdx[subjKeyOf(v)], tier));
      if (pool.length) return Object.assign({}, pool[0], { subjectTier: tier.join("/"), subjectOk: true });
    }
    return null;   // 指定科目不命中 → 不匹配（不是"随便找个同额的"）
  }
  const pool = near.filter(eq);
  return pool.length ? Object.assign({}, pool[0], { subjectTier: "", subjectOk: false }) : null;
}

// OA 发起人名册：用于核对 NCC 凭证摘要归属（摘要形如「付示例人员D报销体检费」）
let PERSONS = null;                       // [{name}] 按长度降序，避免"张三"先于"张三丰"命中
const PERSON_IN_CACHE = new Map();        // explanation → 命中的发起人
// exclude：已知本人的名字（摘要同时含本人与他人时，用于找出"另一个人"）
function firstPersonIn(ex, exclude) {
  const s = String(ex || "");
  if (!s || !PERSONS) return "";
  const ck = exclude ? s + "||" + exclude : s;
  let hit = PERSON_IN_CACHE.get(ck);
  if (hit === undefined) {
    hit = "";
    for (const q of PERSONS) {
      if (q === exclude) continue;
      if (s.includes(q)) { hit = q; break; }
    }
    if (PERSON_IN_CACHE.size > 8000) PERSON_IN_CACHE.clear();
    PERSON_IN_CACHE.set(ck, hit);
  }
  return hit;
}

// 台账凭证号核对（2026-10-26）：凭证号重排后旧号可能失效或指向别人的单据
// 三轨核对：①存在性 ②科目口径 ③凭证摘要归属（NCC 摘要含"付XX报销…"，与 OA 发起人对不上即错位）
// 报销多单合并一证很常见，金额不等不作为失效条件
function checkLedgerVno(vno, idx, subjIdx, tiers, amount, endDay, person) {
  const vnos = splitVnos(normalizeVoucher(vno));
  if (!vnos.length) return { ok: false, note: "", replacement: "" };
  const idxVn = {};
  for (const v of idx) idxVn[`${v.period}期${v.num}号`] = v;
  const periods = new Set(idx.map(v => String(v.period).padStart(2, "0")));
  const miss = [], subjBad = [], wrongOwner = [];
  for (const vn of vnos) {
    const p = parseVno(vn);
    const v = idxVn[vn];
    if (!v) {
      // 索引未覆盖该账期（老账期/跨年）→ 不可判定，按原号采信
      if (!p || !periods.has(p.period)) continue;
      miss.push(vn);
      continue;
    }
    if (subjIdx && tiers && tiers.length) {
      const subs = subjIdx[subjKeyOf(v)] || [];
      if (subs.length && !tiers.some(t => tierHit(subs, t))) { subjBad.push(vn); continue; }
    }
    // 摘要归属：NCC 摘要里若出现别的 OA 发起人，说明这个号已经被重排给别人了
    // 2026-10-27 补充：摘要既不含本人、也不含「报销」二字的，基本不是报销凭证（如"付XX公司人工费借款"），
    // 报销单挂到这类凭证上必是错位（合并记账的报销凭证摘要一定带"报销"）
    if (person) {
      const ex = String(v.explanation || "");
      if (!ex.includes(person)) {
        const other = firstPersonIn(ex, person);
        if (other) wrongOwner.push(`${vn}→${other}`);
        else if (!/报销/.test(ex)) wrongOwner.push(`${vn}（摘要非报销："${ex.slice(0, 14)}"）`);
      }
    }
  }
  const end = String(endDay || "").slice(0, 10);
  const near = end
    ? idx.filter(v => v.date && Math.abs((new Date(v.date) - new Date(end)) / 86400000) <= 60)
        .map(v => ({ ...v, gap: Math.abs((new Date(v.date) - new Date(end)) / 86400000) }))
        .sort((a, b) => a.gap - b.gap)
    : [];
  // 重找：先排除摘要已属他人的凭证；有本人姓名时优先本人
  const pool = near.filter(v => {
    if (!person) return true;
    const who = firstPersonIn(String(v.explanation || ""));
    return !who || who === person;
  });
  const mine = person ? pool.filter(v => String(v.explanation || "").includes(person)) : [];
  // 重找①全局 60 天窗口：有发起人时只认「摘要含本人」的凭证，宁可留空也不给同额的别人的凭证
  let cand = amount != null
    ? (person ? pickCand(mine, subjIdx, amount, tiers) : pickCand(pool, subjIdx, amount, tiers))
    : null;
  let fromNeighbor = false;
  // 重找②邻号兜底（2026-10-26 用户口径）：重排幅度不大，台账号前后 5 个号内再比一次
  if (!cand && vnos.length === 1) {
    const nbr = neighborVouchers(idx, vnos[0], 5);
    if (nbr.length) {
      // 先剔除摘要已明确属于他人的凭证
      const nPool = nbr.filter(v => {
        if (!person) return true;
        const who = firstPersonIn(String(v.explanation || ""));
        return !who || who === person;
      });
      const nMine = person ? nPool.filter(v => String(v.explanation || "").includes(person)) : [];
      cand = (amount != null ? pickCand(nMine, subjIdx, amount, tiers) : null)   // 本人 + 同额
          || (nMine.length === 1 ? nMine[0] : null)                              // 本人唯一（推断为合并记账）
          || (amount != null ? pickCand(nPool, subjIdx, amount, tiers) : null);  // 同额、摘要无人名
      if (cand) fromNeighbor = true;
    }
  }
  const actual = cand ? `${cand.period}期${cand.num}号` : "";
  const actualPk = cand ? String(cand.pk || "") : "";
  // 台账号对应的当前 PK（存在时才有效）
  const ledgerPk = vnos.length === 1 && idxVn[vnos[0]] ? String(idxVn[vnos[0]].pk || "") : "";

  if (miss.length || subjBad.length || wrongOwner.length) {
    const reason = [
      miss.length ? "台账号 NCC 无此凭证：" + miss.join("、") : "",
      subjBad.length ? "台账号科目不符：" + subjBad.join("、") : "",
      wrongOwner.length ? "台账号归属他人：" + wrongOwner.join("、") : "",
    ].filter(Boolean).join("；");
    return { ok: false, note: reason + (actual && fromNeighbor ? "；邻近号推定 " + actual : ""),
             replacement: actual, replacementPk: actualPk, pk: ledgerPk, fromNeighbor };
  }
  // 存在、科目相符、归属本人 → 再做一次独立实号比对（金额能对上才有实号；合并记账单属正常）
  // 只在实号日期贴近单据时才提示，避免同额撞车把相隔两月的凭证报成"不一致"
  const led = vnos.join("、");
  if (actual && actual !== led && cand && (fromNeighbor || cand.gap <= 20))
    return { ok: true, fromNeighbor, pk: ledgerPk, replacementPk: actualPk,
             note: `台账 ${led} 与实际匹配 ${actual} 不一致（${fromNeighbor ? "邻近号" : `同科目+同金额+${Math.round(cand.gap)}天内`}），请核对`,
             replacement: "" };
  return { ok: true, note: "", replacement: "", replacementPk: "", pk: ledgerPk, fromNeighbor: false };
}

function build(nccIndex) {
  const oa = oaDoneRead();
  const ov = read("oa_overrides.json", {});
  const { reimIdx, conIdx } = indexes();
  const units = read("oa_units.json", { units: {} }).units || {};
  // OA 表单结构解析结果（oa_form_fetch.js 生成）：fdId → { amount, amountField, fields }
  const forms = read("oa_form.json", { forms: {} }).forms || {};
  // 发起人名册（长名优先，避免短名误命中），人数变化时重建
  const persons = [...new Set(oa.rows.map(r => r.person).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!PERSONS || PERSONS.length !== persons.length) { PERSONS = persons; PERSON_IN_CACHE.clear(); }
  nccIndex = nccIndex || {};
  const VK = VPK.make(nccIndex);       // 本次构建的 PK ↔ 号 索引（按账簿）
  const out = { fetchedAt: oa.fetchedAt, scanned: oa.scanned, total: oa.total, cats: CATS.map(c => ({ key: c.key, name: c.name })), projects: {},
                pkCoverage: { withPk: 0, withoutPk: 0, moved: 0, missing: 0 } };

  const subjAll = {};
  const subjOf = (proj) => (subjAll[proj] !== undefined ? subjAll[proj] : (subjAll[proj] = subjectsIndexOf(proj)));

  for (const r of oa.rows) {
    const cat = categoryOf(r.title, r.docNo);
    if (!cat) continue;                             // 汇总单跳过
    // 携程差旅申请单取数范围（2026-10-26 用户定）：申请单位必须是「示例建工二分」；成本归集部门为「【示例建工】XX项目」
    // 「二分公司」这类写法照常保留（不当作示例电力体系），示例电力体系的单据剔除
    //
    // 2026-12-10 修订（用户第 5 条：ID0046）：
    //   原规则「申请单位不是示例建工二分就剔除」会把「申请单位写了示例电力建设有限公司、
    //   但成本归集部门是【示例建工】示例…项目」的单据一起丢掉（该单成本归属是对的，只是借户名/申请主体
    //   写成了电力公司）。用户口径：**以成本归属为准**，成本归集部门命中【示例建工】项目就抓进来；
    //   只有成本归集部门为空时，才退回看申请单位。
    const isChengji = /^CLSQD/i.test(String(r.docNo || ""));
    if (cat === "report" && isChengji) {
      const fm = forms[r.fdId];
      if (fm) {
        const unit = String((fm.fields || {})["申请单位"] || "");
        const cost = String((fm.fields || {})["成本归集部门"] || "");
        const costOk = /^【示例建工】/.test(cost) || /二分公司/.test(cost);
        const unitOk = /示例建工集团第二分公司/.test(unit);
        if (!costOk && !(unitOk && !cost.trim())) continue;   // 成本归属不是示例建工项目 → 剔除（无成本归属时才看申请单位）
      }
    }
    r.category = cat;
    r.project = projectOf(r.title, r.fdId, units);   // 标题 → 填制单位 → 往来单位
    const supplier = supplierOf(r.title);
    const catDef = CATS.find(c => c.key === cat) || {};
    // ---- PK 身份（2026-10-27 用户定）----
    // overrides.voucherPk 存 pk_voucher（身份），voucherNo 只是填写当时的号；
    // 读取时号一律由 PK 反解 → NCC 删号重排后仍指向同一张凭证，不会串号。
    // 未固化的老数据（只有 voucherNo）按号现查一次 PK，仅作展示，不动文件（固化走 oa_vno_pk_fix.js）。
    const o = ov[r.fdId] || {};
    const pkRef = String(o.voucherPk || "");
    const filledNo = String(o.voucherNo || "");
    const fol = (pkRef || filledNo) ? VK.follow(r.project, pkRef || filledNo, filledNo) : null;
    const pkMoved = fol ? fol.moved : [];          // PK 仍在，但号变了（重排）→ 自动跟随
    const pkMissing = fol ? fol.missing : [];      // PK / 号在 NCC 查无 → 需人工重填
    const vnoShown = fol && fol.vnos.length ? fol.vnos.join("、") : filledNo;
    if (vnoShown) { if (pkRef) out.pkCoverage.withPk++; else out.pkCoverage.withoutPk++; }
    if (pkMoved.length) out.pkCoverage.moved++;
    if (pkMissing.length) out.pkCoverage.missing++;
    // 不需匹配凭证号、不显示判定：资金计划（付款类）/ 外经证（开票类）/ 经办人甲整类
    const noMatch = !!(catDef.noMatchTest && catDef.noMatchTest.test(r.title)) || catDef.key === "operator_a";
    const idx = nccIndex[r.project] || [];
    const subjIdx = subjOf(r.project);
    let match = null, amount = null, docType = "", amountSource = "", amountFromNcc = false, suggestVoucher = "", suggestPk = "", ledgerNote = "";

    if (!noMatch && LEDGER_MATCH && cat === "report" && reimIdx[norm(r.docNo)]) {
      const d = reimIdx[norm(r.docNo)];
      match = { voucherNo: d.voucherNo, bookPeriod: d.bookPeriod, source: "报销台账", type: d.type,
                invoices: d.invoiceCount, tax: (d.invoices || []).reduce((s, i) => s + (i.tax || 0), 0),
                noTax: (d.invoices || []).reduce((s, i) => s + (i.noTax || 0), 0) };
      amount = d.amount; docType = d.type; amountSource = "台账";
      // 台账凭证号只作参考提示，不自动判定已记账（前期单据由用户逐笔补录）
      // 但凭证号重排过，必须核一遍：台账号在 NCC 存在 + 科目落在报销口径内才算数
      if (d.voucherNo) {
        const chk = checkLedgerVno(d.voucherNo, idx, subjIdx, catDef.subjectTiers, d.amount, r.endTime, r.person);
        ledgerNote = chk.note || "";
        suggestVoucher = chk.ok ? d.voucherNo : (chk.replacement || "");   // 重找得到才给替代号，否则留空人工核对
        suggestPk = chk.ok ? (chk.pk || "") : (chk.replacementPk || "");   // 参考号的 PK，回写时一并固化
      }
    } else if (!noMatch && LEDGER_MATCH && cat === "settle" && conIdx[norm(r.docNo)]) {
      const c = conIdx[norm(r.docNo)];
      match = { voucherNo: c.voucherNo, bookPeriod: "", source: "合同结算台账", type: c.matType, yishui: c.yishuiStatus };
      if (c.voucherNo) suggestVoucher = c.voucherNo;
      amount = c.amount; docType = c.matType || "合同结算"; amountSource = "台账";
    }
    // 标题金额（携程单不走标题：口径固定为「补助总金额 + 个人差旅支付总金额」）
    if (amount == null && !isChengji) { const t = amountFromTitle(r.title); if (t != null) { amount = t; amountSource = "标题"; } }

    // OA 表单金额（整张表单字段结构已解析，取「本次结算总金额」这类权威字段）——优先于 NCC 反查
    if (amount == null && forms[r.fdId] && forms[r.fdId].amount != null) {
      amount = Number(forms[r.fdId].amount);
      amountSource = "OA表单：" + (forms[r.fdId].amountField || "金额");
    }

    // 携程单：个人差旅支付明细（订票明细表的「个人垫付金额」合计 + 明细行）
    let personalAmount = null, travelRows = [];
    if (isChengji && forms[r.fdId]) {
      travelRows = ((forms[r.fdId].tables || {})["订票明细表"] || []).filter(Boolean);
      personalAmount = Number(travelRows.reduce((s, x) => s + (Number(String(x["个人垫付金额"] || 0).replace(/,/g, "")) || 0), 0).toFixed(2));
    }

    // 仅「机械设备租赁结算」标题无金额时才从 NCC 反查（其他流程不许猜金额）
    const rentSettle = !noMatch && /机械设备租赁结算/.test(r.title);    if (amount == null && rentSettle && idx.length) {
      const end = (r.endTime || "").slice(0, 10);
      const key = supplier ? supplier.slice(0, 6) : "";
      const cand = idx
        .filter(v => v.date && Math.abs((new Date(v.date) - new Date(end)) / 86400000) <= 70)
        .filter(v => key ? String(v.explanation || "").includes(key) : /租赁/.test(v.explanation || ""))
        .sort((a, b) => Math.abs(new Date(a.date) - new Date(end)) - Math.abs(new Date(b.date) - new Date(end)))[0];
      if (cand) {
        amount = Number(cand.totaldebit);
        amountSource = "NCC凭证(" + (key ? "客商" : "关键词") + ")";
        amountFromNcc = true;
        suggestVoucher = `${cand.period}期${cand.num}号`;
        suggestPk = String(cand.pk || "");
      }
    }
    // 科目口径匹配（2026-10-26 用户定）：按类目 subjectTiers 优先级逐层筛，命中即停；
    // 有科目索引时完全不看口径外凭证，宁可"未匹配"也不给错号
    if (!noMatch && !catDef.manualOnly && !match && idx.length && amount != null && !amountFromNcc) {
      const end = (r.endTime || "").slice(0, 10);
      const near = idx
        .filter(v => v.date)
        .map(v => ({ ...v, gap: Math.abs((new Date(v.date) - new Date(end)) / 86400000) }))
        .filter(v => v.gap <= 60)
        .sort((a, b) => a.gap - b.gap);
      const cand = pickCand(near, subjIdx, amount, catDef.subjectTiers);
      if (cand) {
        match = { voucherNo: `${cand.period}期${cand.num}号`, bookPeriod: cand.period,
                  pk: String(cand.pk || ""),
                  source: cand.subjectOk ? `NCC凭证（科目:${cand.subjectTier}+金额+日期）` : "NCC凭证（金额+日期·未校验科目）",
                  gapDays: Math.round(cand.gap), explanation: cand.explanation, subjectTier: cand.subjectTier || "" };
        if (!suggestVoucher) { suggestVoucher = match.voucherNo; suggestPk = match.pk; }   // 仅作参考提示，不改状态
      }
    }

    let status = "unposted";
    if (o.status === "ignored") status = "ignored";
    const isAuto = o.status === "auto_posted" && !!o.auto;   // 自动回写标记（applyMatches 写入）
    let itemForced = "";

    // 手工填写凭证号 → 已记账·手动匹配（保留人工来源标记；自动匹配后期才启用）
    // noMatch 单据（资金计划/外经证/经办人甲）不参与凭证号匹配与校验
    // pkFixNote：oa_vno_pk_fix.js 留下的修正说明（原号与本单不符已清空 / 号缺期数），一并展示
    const fixNote = String(o.pkFixNote || "");
    let vnoWarn = fixNote;
    if (!noMatch && (vnoShown || pkRef)) {
      match = Object.assign({}, match, { voucherNo: vnoShown,
        voucherPk: fol && fol.pks.length ? fol.pks.join("、") : pkRef,
        source: isAuto ? "自动匹配" : "手工填写", manual: !isAuto });
      if (status !== "ignored") status = isAuto ? "auto_posted" : "manual_posted";
      // 逐项校验（全部列出，不只报第一个）：PK 存在性 / NCC 存在性 / 制单日期 / 金额（含拆分判定）
      const vnos = splitVnos(vnoShown);
      const idxVn = {};
      for (const v of idx) idxVn[`${v.period}期${v.num}号`] = v;
      const endDay = (r.endTime || "").slice(0, 10);
      const problems = [];
      let sum = 0;
      const miss = [], early = [], unparsed = [];
      // PK 失联（凭证被删除）优先报：此时号已不可信，不能再按号核对金额
      if (pkMissing.length) problems.push("凭证已不在 NCC（PK 失联，可能被删除）：" + pkMissing.map(x => x.raw).join("、") + "，请重填");
      for (const vn of vnos) {
        // 格式缺期数（合同结算台账写的是「凭证13号」）→ 无法核对，不报错，交人工补期数
        if (!/^\d{1,2}期\d{1,4}号$/.test(vn)) { unparsed.push(vn); continue; }
        const v = idxVn[vn];
        if (!v) { miss.push(vn); continue; }
        sum += Number(v.totaldebit || 0);
        if (endDay && v.date && String(v.date).slice(0, 10) < endDay) early.push(`${vn}(${String(v.date).slice(0,10)})`);
      }
      if (miss.length && !pkMissing.length) problems.push("NCC 无此凭证号：" + miss.join("、"));
      // 日期早警告仅对单凭证号有意义：拆分记账多号时第一期凭证日期必然早于流程结束，属自然特征不算问题
      // 自动回写 / 报销类：先记账后走完流程是常态，不报日期告警
      if (vnos.length === 1 && early.length && !isAuto && cat !== "report") problems.push("制单日期早于流程结束：" + early.join("、"));
      // 报销类：多单合并一证是常态，金额天然不等 → 不比金额，改核「凭证摘要里的人是不是本单发起人」
      // 摘要既不含本人也不含"报销" → 不是报销凭证，必是错位（2026-10-27）
      if (cat === "report" && !pkMissing.length) {
        const wrong = [];
        for (const vn of vnos) {
          const v = idxVn[vn];
          if (!v || !r.person) continue;
          const ex = String(v.explanation || "");
          if (ex.includes(r.person)) continue;
          const other = firstPersonIn(ex, r.person);
          if (other) wrong.push(`${vn}→${other}`);
          else if (!/报销/.test(ex)) wrong.push(`${vn}→摘要非报销（"${ex.slice(0, 14)}"）`);
        }
        if (wrong.length) problems.push("凭证摘要归属他人：" + wrong.join("、"));
      } else if (!pkMissing.length && !unparsed.length && amount != null && Math.abs(sum - amount) > 0.02) {
        const diff = Number((amount - sum).toFixed(2));
        // 拆分判定：差额能在 NCC 找到等额凭证（日期不早于已填凭证）→ 疑似拆分，提示补录
        const filledDates = vnos.map(vn => idxVn[vn] && idxVn[vn].date).filter(Boolean).map(d => String(d).slice(0, 10)).sort();
        const since = filledDates.length ? filledDates[filledDates.length - 1] : endDay;
        const cand = idx
          .filter(v => Math.abs(Number(v.totaldebit) - Math.abs(diff)) < 0.02 && v.date)
          .filter(v => !since || String(v.date).slice(0, 10) >= since)
          .sort((a, b) => String(a.date).localeCompare(String(b.date)))[0];
        if (cand && diff > 0.02)
          problems.push(`疑似拆分：已记 ${sum.toFixed(2)}，差额 ${diff.toFixed(2)} 疑对应 ${cand.period}期${cand.num}号（${String(cand.date).slice(0,10)}），流程结束后补录`);
        else
          problems.push(`金额不符：凭证合计 ${sum.toFixed(2)} vs 流程 ${amount}`);
      }
      vnoWarn = [fixNote, problems.join("；")].filter(Boolean).join("；");

      // 强制修正：只对「自动回写」的号生效，人工填写的号一律不动（2026-10-26 用户反馈被改回）
      // 2026-10-27：修正后同时固化 PK，避免下一次重排再次错指
      let forcedFrom = "";
      if (isAuto && vnoWarn && vnoWarn.indexOf("金额不符") === 0 && vnos.length === 1) {
        const near = idx
          .filter(v => amount != null && v.date)
          .map(v => ({ ...v, gap: Math.abs((new Date(v.date) - new Date(endDay)) / 86400000) }))
          .filter(v => v.gap <= 60)
          .sort((a, b) => a.gap - b.gap);
        const cand = pickCand(near, subjIdx, amount, catDef.subjectTiers);   // 修正也须过科目口径
        if (cand) {
          const correct = `${cand.period}期${cand.num}号`;
          if (correct !== vnoShown) {
            const ovAll = read("oa_overrides.json", {});
            ovAll[r.fdId] = Object.assign({}, ovAll[r.fdId], {
              voucherNo: correct,
              voucherPk: String(cand.pk || ""),
              forcedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
              forcedFrom: vnoShown,
            });
            write("oa_overrides.json", ovAll);
            forcedFrom = vnoShown;
            match.voucherNo = correct;
            match.voucherPk = String(cand.pk || "");
            vnoWarn = fixNote;
          }
        }
      }
      if (forcedFrom) itemForced = forcedFrom;   // 记录到 item（外层赋值）
    }

    // 拆分支付检测：流程金额 = 日期相近的多张凭证合计（一流程对多凭证，如 9月付一半、10月付一半）
    let splitVouchers = [];
    if (!noMatch && !catDef.manualOnly && amount != null && idx.length && !match && catDef && !catDef.noStatus) {
      const end = (r.endTime || "").slice(0, 10);
      let pool = idx.filter(v => v.date && Math.abs((new Date(v.date) - new Date(end)) / 86400000) <= 60);
      // 拆分候选同样要过科目口径（命中任一优先级层级即可）
      if (subjIdx && catDef.subjectTiers && catDef.subjectTiers.length)
        pool = pool.filter(v => catDef.subjectTiers.some(t => tierHit(subjIdx[subjKeyOf(v)], t)));
      const near = pool
        .sort((a, b) => Math.abs(new Date(a.date) - new Date(end)) - Math.abs(new Date(b.date) - new Date(end)))
        .slice(0, 30);
      const eq = (s) => Math.abs(s - amount) < 0.02;
      for (let i = 0; i < near.length && !splitVouchers.length; i++) {
        for (let j = i + 1; j < near.length; j++) {
          if (eq(Number(near[i].totaldebit) + Number(near[j].totaldebit))) {
            splitVouchers = [`${near[i].period}期${near[i].num}号`, `${near[j].period}期${near[j].num}号`];
            break;
          }
          for (let k = j + 1; k < near.length; k++) {
            if (eq(Number(near[i].totaldebit) + Number(near[j].totaldebit) + Number(near[k].totaldebit))) {
              splitVouchers = [`${near[i].period}期${near[i].num}号`, `${near[j].period}期${near[j].num}号`, `${near[k].period}期${near[k].num}号`];
              break;
            }
          }
        }
      }
    }

    // 已填多凭证号（≥2 个号）= 拆分记账（用户补录完成后 warn 已清空，但拆分标记仍应保留）
    let splitFilled = false;
    if (match && match.voucherNo) {
      const mv = splitVnos(match.voucherNo);
      if (mv.length >= 2) { splitVouchers = mv; splitFilled = true; }
    }

    const item = {
      fdId: r.fdId, title: r.title, docNo: r.docNo, person: r.person, supplier,
      endTime: r.endTime, node: r.node, category: cat, project: r.project,
      amount, amountSource, docType, match, status, suggestVoucher, suggestPk, vnoWarn,
      // PK 身份字段（2026-10-27）：供凭证反查按 PK 关联，号重排不影响
      voucherPk: fol && fol.pks.length ? fol.pks.join("、") : "",
      vnoShown: vnoShown || "",
      pkMoved: pkMoved.length ? pkMoved : null,
      pkMissing: pkMissing.length ? pkMissing.map(x => x.raw) : null,
      noMatch, ledgerNote: (!noMatch && vnoShown && !isAuto) ? "" : ledgerNote,
      personalAmount, travelRows: travelRows.length ? travelRows : null,
      forcedFrom: itemForced || "",
      splitVouchers: splitVouchers.length ? splitVouchers : null,
      splitFilled,
      shared: null,
      judge: o.status ? { status: o.status, note: o.note || "", at: o.at || "", voucherNo: vnoShown || "" } : (vnoShown ? { voucherNo: vnoShown } : null),
    };
    const p = (out.projects[r.project] = out.projects[r.project] || { counts: {} });
    for (const c of CATS) if (!p[c.key]) p[c.key] = [];
    p[r.category].push(item);
  }

  // 已记账组排序键：凭证号「期间*100000+号」，拆分多号取第一个，无号排最后
  const vkey = (x) => {
    const first = splitVnos((x.match && x.match.voucherNo) || "")[0] || "";
    const pv = parseVno(first);
    return pv ? Number(pv.period) * 100000 + pv.num : -1;
  };
  for (const p of Object.values(out.projects)) {
    // 同一凭证号被多单共用 → 标记共用（只提示，不再要求确认；确认入口取消）
    const byVn = {};
    for (const c of CATS) {
      if (c.key === "report" || c.noStatus) continue;   // 报销多单合一是常态；无状态列的分类不需要
      for (const it of p[c.key] || []) {
        const vn = it.match && it.match.voucherNo;
        if (!vn) continue;
        (byVn[vn] = byVn[vn] || []).push(it);
      }
    }
    for (const [vn, arr] of Object.entries(byVn)) {
      if (arr.length < 2) continue;
      for (const it of arr) it.shared = { voucherNo: vn, count: arr.length, docs: arr.map(x => x.docNo) };
    }
    for (const c of CATS) {
      const k = c.key;
      // 排序：未记账 → 已记账 → 忽略；未记账按结束时间倒序，已记账按凭证号
      p[k].sort((a, b) => {
        // 不需匹配类（资金计划/外经证/经办人甲）排最后，不占"待处理"视线
        const ga = a.noMatch ? 3 : a.status === "unposted" ? 0 : a.status === "ignored" ? 2 : 1;
        const gb = b.noMatch ? 3 : b.status === "unposted" ? 0 : b.status === "ignored" ? 2 : 1;
        if (ga !== gb) return ga - gb;
        if (ga === 0) return (b.endTime || "").localeCompare(a.endTime || "");
        if (ga === 1) return vkey(b) - vkey(a);   // 已记账：凭证号倒序（10期 > 09期，同期号大在前）
        return (b.endTime || "").localeCompare(a.endTime || "");
      });
      p.counts[k] = p[k].length;
      p.counts[k + "Unposted"] = p[k].filter(x => x.status === "unposted" && !x.noMatch).length;
      p.counts[k + "Posted"] = p[k].filter(x => x.status === "manual_posted" || x.status === "auto_posted").length;
      p.counts[k + "Ignored"] = p[k].filter(x => x.status === "ignored").length;
    }
  }
  return out;
}

// ---------- 匹配结果回写（2026-10-26 用户授权） ----------
// 把可自动判定的匹配置为「已记账·自动」，总览的待处理数随之下降；auto=true 便于一键撤销
// 只写：未记账 + 有疑号 + 无台账疑点 + 非免匹配类；幂等（同号同状态跳过）
// 2026-10-27：同时写 voucherPk（PK 身份），号只是 PK 的显示名
function applyMatches(merged) {
  const ov = read("oa_overrides.json", {});
  const docs = [];
  for (const p of Object.values((merged && merged.projects) || {})) {
    for (const c of CATS) {
      if (c.noStatus) continue;
      for (const it of p[c.key] || []) {
        if (it.noMatch || it.status !== "unposted" || !it.suggestVoucher || it.ledgerNote) continue;
        const vno = normalizeVoucher(it.suggestVoucher);
        const pk = String(it.suggestPk || (it.match && it.match.pk) || "");
        const prev = ov[it.fdId] || {};
        if (prev.noAuto) continue;   // 用户手工清空过 → 尊重人为判断，不再自动填
        // 刚被 PK 核对清空的（原号与本单不符）→ 等人工重填，不许自动填回同一个错号
        if (prev.pkFixNote && !prev.voucherNo) continue;
        if (prev.voucherNo === vno && prev.status === "auto_posted" && prev.auto) continue;
        const at = new Date().toISOString().slice(0, 16).replace("T", " ");
        ov[it.fdId] = { status: "auto_posted", voucherNo: vno, voucherPk: pk, auto: true, at,
                        autoSource: (it.match && it.match.source) || "" };
        docs.push(it.docNo);
      }
    }
  }
  if (docs.length) write("oa_overrides.json", ov);
  return { applied: docs.length, docs };
}

// ---------- 按 PK 校正台账号（2026-10-27 用户定：OA 凭证号按 PK 方式修改） ----------
// 只处理「已固化 PK」的单据：PK 是身份，号变了就跟着改，不会再指到别人的凭证上。
// 返回改动清单（不写盘，由调用方决定是否落盘），并统计覆盖率供页面提示。
function syncPkVno(merged) {
  const ov = read("oa_overrides.json", {});
  const changes = [];
  for (const p of Object.values((merged && merged.projects) || {})) {
    for (const c of CATS) {
      for (const it of p[c.key] || []) {
        if (!it.voucherPk) continue;
        const o = ov[it.fdId];
        if (!o || !o.voucherPk) continue;
        if (String(o.voucherNo || "") === String(it.vnoShown || "")) continue;
        ov[it.fdId] = Object.assign({}, o, {
          voucherNo: it.vnoShown,
          pkFixedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
          pkFixedFrom: o.voucherNo || "",
        });
        changes.push({ fdId: it.fdId, docNo: it.docNo, from: o.voucherNo || "", to: it.vnoShown, pk: it.voucherPk });
      }
    }
  }
  if (changes.length) write("oa_overrides.json", ov);
  return { changed: changes.length, changes };
}

// 撤销全部自动回写（手工填写与忽略不受影响）：转成 noAuto 标记，撤销后不再被自动填回
function unapplyAuto() {
  const ov = read("oa_overrides.json", {});
  const at = new Date().toISOString().slice(0, 16).replace("T", " ");
  let n = 0;
  for (const [k, v] of Object.entries(ov)) {
    if (v && v.auto) { ov[k] = { noAuto: true, at }; n++; }
  }
  if (n) write("oa_overrides.json", ov);
  return { removed: n };
}

// 保存判定 / 手工凭证号；voucherPk 由调用方按 NCC 索引解析后传入（2026-10-27 PK 身份）
// 人工改号时旧 PK 一律作废：宁可回到"只有号"的状态，也不能让新号顶着旧 PK 指向别的凭证
function judge(fdId, status, note, voucherNo, voucherPk) {  if (!fdId) throw new Error("缺 fdId");
  if (!["ignored", ""].includes(status)) throw new Error("非法状态: " + status);
  const ov = read("oa_overrides.json", {});
  const prev = ov[fdId] || {};
  const next = { status: status, note: note !== undefined ? note : (prev.note || ""),
                 at: new Date().toISOString().slice(0, 16).replace("T", " "),
                 voucherNo: voucherNo !== undefined ? normalizeVoucher(voucherNo) : (prev.voucherNo || "") };
  if (voucherNo !== undefined) {
    next.voucherPk = next.voucherNo ? String(voucherPk || "") : "";
    next.pkAt = next.voucherPk ? next.at : "";
  } else if (prev.voucherPk) {
    next.voucherPk = prev.voucherPk;      // 只改判定不动号 → PK 原样保留
  }
  if (!next.status && !next.voucherNo) ov[fdId] = { noAuto: true, at: next.at };  // 清空 = 该单不再自动回写
  else ov[fdId] = next;
  write("oa_overrides.json", ov);
  return ov[fdId] || null;
}

// 凭证号 → PK 串（按账簿索引解析；解析不出的号原样保留，便于人工复查）
function refOfVno(book, vnoStr, idxAll) {
  try { return VPK.make(idxAll || {}).refOf(book, vnoStr); } catch (e) { return ""; }
}

// ---------- 凭证草稿 ----------
function docLines(d, amount) {
  const invs = d.invoices || [];
  let noTax = invs.reduce((s, i) => s + (i.noTax || 0), 0);
  let tax = invs.reduce((s, i) => s + (i.tax || 0), 0);
  const gap = Number((amount - (noTax + tax)).toFixed(2));
  if (gap < -0.02) noTax = Number((amount - tax).toFixed(2));
  return { noTax, tax, gap, type: d.type };
}

function draft(fdIds) {
  const ids = Array.isArray(fdIds) ? fdIds : [fdIds];
  const oa = oaDoneRead();
  const { reimIdx } = indexes();
  const rows = ids.map(id => oa.rows.find(r => r.fdId === id)).filter(Boolean);
  if (!rows.length) throw new Error("未找到流程");
  const docs = rows.map(r => ({ row: r, d: reimIdx[norm(r.docNo)] }));
  const missing = docs.filter(x => !x.d);
  if (missing.length) throw new Error("有 " + missing.length + " 单未匹配到报销台账，无法生成（" + missing.map(x => x.row.docNo).join("、") + "）");

  if (docs.length === 1) {
    const { row, d } = docs[0];
    const amount = d.amount;
    const { noTax, tax, gap } = docLines(d, amount);
    const lines = [
      { summary: d.yssy || d.type, subject: "（待选）合同履约成本 / 管理费用", debit: Number(noTax.toFixed(2)), credit: 0 },
      { summary: "进项税额", subject: "应交税费-应交增值税-进项税额", debit: Number(tax.toFixed(2)), credit: 0 },
    ];
    if (gap > 0.02) lines.push({ summary: "差旅补助（无票，无进项）", subject: "（待选）合同履约成本 / 应付职工薪酬", debit: gap, credit: 0 });
    lines.push({ summary: d.yssy || d.type, subject: "（待选）银行存款 / 其他应收款-备用金", debit: 0, credit: amount });
    return {
      merged: false, count: 1, docNo: d.docNo, title: row.title, endTime: row.endTime, person: row.person,
      type: d.type, amount, noTax: Number(noTax.toFixed(2)), tax: Number(tax.toFixed(2)),
      invoices: (d.invoices || []).map(i => ({ invNo: i.invNo, invType: i.invType, billingDate: i.billingDate, noTax: i.noTax, tax: i.tax, total: i.total })),
      lines, warning: "草稿仅供核对：科目/辅助核算需按目标账簿取 PK（跨账簿 PK 不通用），确认后走 ncc-voucher-entry 管线录入，工作台不直接提交 NCC。",
    };
  }

  // 多单合并：按科目汇总，一张凭证
  let sumNoTax = 0, sumTax = 0, sumGap = 0, sumAmount = 0;
  const per = [];
  for (const { row, d } of docs) {
    const amount = d.amount;
    const { noTax, tax, gap } = docLines(d, amount);
    sumNoTax += noTax; sumTax += tax; sumGap += Math.max(0, gap); sumAmount += amount;
    per.push({ docNo: d.docNo, person: d.person, type: d.type, amount, noTax: Number(noTax.toFixed(2)), tax: Number(tax.toFixed(2)) });
  }
  const lines = [
    { summary: `报销合并（${docs.length}单）`, subject: "（待选）合同履约成本 / 管理费用", debit: Number(sumNoTax.toFixed(2)), credit: 0 },
    { summary: "进项税额（合并）", subject: "应交税费-应交增值税-进项税额", debit: Number(sumTax.toFixed(2)), credit: 0 },
  ];
  if (sumGap > 0.02) lines.push({ summary: "差旅补助（无票，无进项）", subject: "（待选）合同履约成本 / 应付职工薪酬", debit: Number(sumGap.toFixed(2)), credit: 0 });
  lines.push({ summary: `报销合并（${docs.length}单）`, subject: "（待选）银行存款 / 其他应收款-备用金", debit: 0, credit: Number(sumAmount.toFixed(2)) });
  return {
    merged: true, count: docs.length,
    docs: per,
    amount: Number(sumAmount.toFixed(2)), noTax: Number(sumNoTax.toFixed(2)), tax: Number(sumTax.toFixed(2)),
    lines,
    warning: "合并草稿：多张报销单合并为一张凭证，借贷按合计金额，分录已按科目汇总。请在 ncc-voucher-entry 录入时逐单核对发票与税额，工作台不直接提交 NCC。",
  };
}

module.exports = { build, judge, draft, applyMatches, unapplyAuto, syncPkVno, refOfVno, read, write, CATS, normalizeVoucher, splitVnos, parseVno, setSubjectLoader, useDB };
