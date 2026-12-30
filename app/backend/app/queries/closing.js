'use strict';
/**
 * 3.0 原生：月度结转看板 + 结转执行记录（2026-12-17 Phase 5）
 * 原实现：legacy/read-models/closingQuery.js + legacy/services/closingExecService.js#runs/readRun。
 *
 * 口径：看父级净额，不看末级（5501 结算额/结转额成对记账）。金额 INTEGER 分。
 */
const { rt } = require('./_runtime');

function bookLabel(book) {
  const b = (rt().cfg.books.books || []).find(x => x.key === book);
  return (b && b.label) || book;
}

/** 账簿月结历史配置（closing-steps.json#books[book].history）：closedPeriods / advisoryChecks / advisoryNote */
function historyCfgOf(book) {
  const cs = (rt().cfg.rules || {}).closingSteps || {};
  const bc = (cs.books || {})[book];
  return (bc && bc.history) || null;
}

const periods = (book) =>
  rt().repo.all('SELECT DISTINCT period FROM v3_ncc_balance WHERE book=? ORDER BY period DESC', [book]).map(r => r.period);

function rowsOf(book, period) {
  return rt().repo.all(`SELECT subject_code code, subject_name name, debit_cents dr, credit_cents cr,
      end_debit_cents endDr, end_credit_cents endCr
    FROM v3_ncc_balance WHERE book=? AND period=?`, [book, period]);
}

/** 该科目 + 所有以它为前缀的下级行 */
function subtreeRows(rows, code) {
  return rows.filter(r => { const c = String(r.code); return c === code || c.startsWith(code); });
}

/**
 * 子树净额：期末借 − 期末贷。
 * 2026-12-21 修复：NCC 余额表父子行同时返回（父行 = 下级合计），原实现把父行与所有下级相加，
 * 导致应付账款/合同履约成本等金额被放大 2–3 倍。现在优先取父级行本身；父级行缺失时只加叶子行。
 */
function netOfPrefix(rows, code) {
  const sub = subtreeRows(rows, code);
  const exact = sub.find(r => String(r.code) === code);
  if (exact) return (exact.endDr || 0) - (exact.endCr || 0);
  let n = 0;
  for (const r of sub) {
    const c = String(r.code);
    if (sub.some(x => { const xc = String(x.code); return xc !== c && xc.startsWith(c); })) continue;
    n += (r.endDr || 0) - (r.endCr || 0);
  }
  return n;
}

/** 子树本期发生（同样不能父子相加：优先取父级行，缺父级行时只加叶子行） */
function occOfPrefix(rows, code) {
  const sub = subtreeRows(rows, code);
  const exact = sub.find(r => String(r.code) === code);
  if (exact) return { dr: exact.dr || 0, cr: exact.cr || 0 };
  let dr = 0, cr = 0;
  for (const r of sub) {
    const c = String(r.code);
    if (sub.some(x => { const xc = String(x.code); return xc !== c && xc.startsWith(c); })) continue;
    dr += r.dr || 0; cr += r.cr || 0;
  }
  return { dr, cr };
}

const fmtName = (n) => String(n || '').replace(/\\/g, '\\').replace(/\.$/, '');

/** 末级行判定：不是任何其他科目前缀的行（NCC 余额表含各层汇总行，父级行再求和会重复计） */
function leafFn(rows) {
  const codes = rows.map(r => String(r.code));
  return (c) => !codes.some(x => x !== c && x.startsWith(c));
}

/** 科目正常方向（SKILL audit_balance.js#normalDir）：D 借 / C 贷 / B 双向
 *  补充：1462 合同结算（已完工未结算/已结算未完工）、1005 内部往来（对内划转）、2221 应交税费（留抵/预交/待认证）
 *  与 2202/1122 往来一本账天然双向，按 B 处理，避免方向体检误报；
 *  其中 2202/1122/222113/222115 另由专项检查（ap_prepay/ar_advance/vat_prepaid/vat_pending）覆盖。 */
function normalDir(code) {
  const p1 = code.slice(0, 1), p2 = code.slice(0, 2);
  if (/^(1005|1462|2202|1122|2221)/.test(code)) return 'B';
  if (p1 === '1') return 'D';
  if (p1 === '2') return 'C';
  if (p2 === '41' || p2 === '43') return 'B';
  if (p1 === '4') return 'C';
  if (p1 === '5' || p1 === '6') return 'D';
  return 'B';
}

/** 父级净额视图（SKILL audit_balance.js 口径）：末级行向所有祖先累加借-贷 + 本期发生；
 *  报告层级判定：子级全是结算额/付款额/结转额等成对后缀 → 报父级；否则往下钻到末级。 */
function balanceView(rows) {
  const isLeaf = leafFn(rows);
  const byCode = new Map(rows.map(r => [String(r.code), r]));
  const kidsOf = {};
  for (const r of rows) {
    const c = String(r.code);
    if (c.length < 6) continue;
    const p = c.slice(0, -2);
    (kidsOf[p] = kidsOf[p] || []).push(c);
  }
  const nmOf = (c) => { const r = byCode.get(c); return r ? String(r.name || '') : ''; };
  const DESIGN_SUFFIX = /(结算额|付款额|结转额|报产值|工作量收入|销项税额|进项税额|付款|收款)$/;
  const allKidsDesign = (c) => (kidsOf[c] || []).length > 0 && kidsOf[c].every(k => DESIGN_SUFFIX.test(nmOf(k)));
  const isReportLevel = (c) => {
    const kids = kidsOf[c] || [];
    if (allKidsDesign(c)) return true;
    if (kids.length === 0) return !DESIGN_SUFFIX.test(nmOf(c)) && !allKidsDesign(c.slice(0, -2));
    return false;
  };
  const agg = {};
  for (const r of rows) {
    const c = String(r.code);
    if (!isLeaf(c)) continue;
    const net = (r.endDr || 0) - (r.endCr || 0), bd = r.dr || 0, bc = r.cr || 0;
    let cur = c;
    while (cur.length >= 4) {
      if (!agg[cur]) agg[cur] = { net: 0, bd: 0, bc: 0 };
      agg[cur].net += net; agg[cur].bd += bd; agg[cur].bc += bc;
      cur = cur.slice(0, -2);
    }
  }
  return { agg, nmOf, isReportLevel };
}

/** 执行全部检查项。返回 { items: [...], summary } */
function checks(book, period) {
  const repo = rt().repo;
  const rows = rowsOf(book, period);
  if (!rows.length) return { empty: true, items: [], summary: { error: 0, warn: 0, info: 0 } };

  const prevPeriods = periods(book).filter(p => p < period);
  const prevRows = prevPeriods.length ? rowsOf(book, prevPeriods[0]) : null;

  const items = [];

  // 1) 5*/6* 顶层科目子树净额不为零（5501 单列，其余合一）
  const tops = [...new Set(rows
    .map(r => String(r.code))
    .filter(c => /^[56]/.test(c) && c.length === 4))];

  for (const code of tops) {
    if (code === '5501') continue;   /* 5501 走下方「成对明细逐对」检查（终验 close_verify.js ② 口径） */
    const net = netOfPrefix(rows, code);
    if (net === 0) continue;
    const row = rows.find(r => String(r.code) === code) || {};
    items.push({
      key: `pl_${code}`, severity: 'error',
      title: `${fmtName(row.name) || code} 期末未归零`,
      detail: `${code} ${fmtName(row.name)} 子树净额 ${(net / 100).toFixed(2)} 元`,
      hint: '5*/6* 损益类月末应结转干净；收入类结转 4103，成本费用类随收入结转',
      amountCents: net, code,
    });
  }

  // 1a) 5501 合同履约成本：成对明细逐对归零（终验 close_verify.js ② 口径）
  // 父级 = 末级科目码去掉末两位（5501070301/5501070302 → 55010703 办公费）；
  // 末级镜像余额（结算额借 / 结转额贷）是设计使然，但每一对按父级汇总的净额必须为 0。
  // 只按末级行汇总，避免 8 位中间级行有余额时重复计入上一级。
  {
    const isLeaf5501 = (c) => !rows.some(x => { const xc = String(x.code); return xc !== c && xc.startsWith(c); });
    const pairNet = new Map();
    for (const r of rows) {
      const c = String(r.code);
      if (!c.startsWith('5501') || c.length <= 6 || !isLeaf5501(c)) continue;
      const p = c.slice(0, -2);
      pairNet.set(p, (pairNet.get(p) || 0) + (r.endDr || 0) - (r.endCr || 0));
    }
    let pairBad = 0;
    for (const [p, net] of pairNet) {
      if (net === 0) continue;
      pairBad++;
      const prow = rows.find(r => String(r.code) === p) || {};
      const nm = fmtName(prow.name) || p;
      items.push({
        key: `pl_5501_pair_${p}`, severity: 'error',
        title: `合同履约成本未结平：${nm.split(String.fromCharCode(92)).pop()}`,
        detail: `${p} ${nm} 结算额−结转额 = ${(net / 100).toFixed(2)} 元（${net > 0 ? '借方' : '贷方'}余额）`,
        hint: '逐对（父级＝末级去掉末两位）净额必须为 0；查结转凭证是否串户、少结或多结',
        amountCents: net, code: p,
      });
    }
    const topNet = netOfPrefix(rows, '5501');
    if (topNet !== 0 && pairBad === 0) {
      items.push({
        key: 'pl_5501', severity: 'error', title: '合同履约成本父级净额不为零',
        detail: `5501 子树净额 ${(topNet / 100).toFixed(2)} 元`,
        hint: '末级成对全平但 5501 子树仍有余额：查 5501 非成对直挂科目',
        amountCents: topNet, code: '5501',
      });
    }
  }

  // 2) 1403 原材料只入不出
  const inv = occOfPrefix(rows, '1403');
  if (inv.dr > 0 && inv.cr === 0) {
    items.push({
      key: 'inv1403_no_out', severity: 'error', title: '原材料只入库未出库',
      detail: `1403 本期借方 ${(inv.dr / 100).toFixed(2)}，贷方 0`,
      hint: '按当月 140301/140302 本期借方发生额全额出库，期末归零；松岭 7-9 月曾累积 35.4 万',
      amountCents: inv.dr, code: '1403',
    });
  }

  // 3) 预交增值税 222113 有余额（只提示）
  const prepaid = rows.find(r => String(r.code) === '222113');
  if (prepaid) {
    const bal = (prepaid.endDr || 0) - (prepaid.endCr || 0);
    if (bal !== 0) {
      items.push({
        key: 'vat_prepaid', severity: 'info', title: '预交增值税 222113 有余额',
        detail: `期末 ${(bal / 100).toFixed(2)} 元（借方）`,
        hint: '按你的口径「预交不转」，月末借方余额属正常状态，系统不会自动转未交增值税',
        amountCents: bal, code: '222113',
      });
    }
  }

  // 4) 待认证进项税额 222115 挂账
  const pending = rows.find(r => String(r.code) === '222115');
  if (pending) {
    const bal = (pending.endDr || 0) - (pending.endCr || 0);
    if (bal !== 0) {
      items.push({
        key: 'vat_pending', severity: 'warn', title: '待认证进项税额有挂账',
        detail: `222115 期末借方 ${(bal / 100).toFixed(2)} 元`,
        hint: '易税完成认证（已认证 20 / 已转出 25）后应转进项税额；长期挂账要查是否漏认证',
        amountCents: bal, code: '222115',
      });
    }
  }

  // 5) 应付账款出现借方余额 + 应收账款贷方余额
  const apNet = netOfPrefix(rows, '2202');
  if (apNet > 0) {
    items.push({
      key: 'ap_prepay', severity: 'warn', title: '应付账款呈借方余额（预付性质）',
      detail: `2202 子树净额 +${(apNet / 100).toFixed(2)} 元`,
      hint: '付款多于结算，属预付；金额大时要看是否漏记结算/成本',
      amountCents: apNet, code: '2202',
    });
  }
  const arNet = netOfPrefix(rows, '1122');
  if (arNet < 0) {
    items.push({
      key: 'ar_advance', severity: 'warn', title: '应收账款呈贷方余额（预收性质）',
      detail: `1122 子树净额 ${(arNet / 100).toFixed(2)} 元`,
      hint: '已收工作量款多于应收，说明多收了工程款或工作量未及时报量',
      amountCents: arNet, code: '1122',
    });
  }

  // 6) 余额停滞：本期零发生且与上期同额（SKILL audit_balance 口径，报告层级父级净额）
  if (prevRows && prevRows.length) {
    const curView = balanceView(rows);
    const prevView = balanceView(prevRows);
    const idle = [];
    for (const [code, a] of Object.entries(curView.agg)) {
      if (Math.abs(a.net) < 0.005) continue;
      if (/^[56]/.test(code)) continue;
      if (!curView.isReportLevel(code)) continue;
      if (a.bd !== 0 || a.bc !== 0) continue;              // 本期零发生
      const pv = prevView.agg[code] ? prevView.agg[code].net : undefined;
      if (pv !== undefined && Math.abs(pv - a.net) < 0.005) idle.push({ code, name: fmtName(curView.nmOf(code)), bal: a.net });
    }
    if (idle.length) {
      items.push({
        key: 'zombie_balance', severity: 'info', title: '余额停滞（本期零发生且与上月同额）',
        detail: `${idle.length} 个：` + idle.slice(0, 6).map(z => `${z.code} ${(z.bal / 100).toFixed(2)}`).join('、')
          + (idle.length > 6 ? ' …' : ''),
        hint: '余额僵住通常是漏结转或挂账未清；逐条看是否该处理',
        amountCents: idle.reduce((s, z) => s + z.bal, 0),
        list: idle,
      });
    }
  }

  // 6b) 应交税费明细 222102–222109 期末必须归零（2026-12-22 用户要求：不允许有余额，附加税结转时核实）
  {
    const leafTax = leafFn(rows);
    const bad = [];
    for (const r of rows) {
      const c = String(r.code || '');
      if (!/^2221(0[2-9])\d*$/.test(c) || !leafTax(c)) continue;
      const net = (r.endDr || 0) - (r.endCr || 0);
      if (net !== 0) bad.push({ code: c, name: fmtName(r.name), bal: net });
    }
    if (bad.length) {
      items.push({
        key: 'tax_payable_102_109', severity: 'error', title: '应交税费 222102–222109 期末有余额',
        detail: bad.map(x => `${x.code} ${fmtName(x.name).split(String.fromCharCode(92)).pop()} ${(x.bal / 100).toFixed(2)}`).join('、'),
        hint: '附加税/企业所得税应计提后归零，222102–222109 不允许带余额月结；先按当月缴纳（借方发生额）计提，余额为负则人工核对',
        amountCents: bad.reduce((s, x) => s + Math.abs(x.bal), 0),
        list: bad, code: bad[0].code,
      });
    }
  }

  // 7) 凭证号连续性（已删凭证不占号）
  const nums = repo.all(`SELECT voucher_no n FROM v3_ncc_voucher_active WHERE book=? AND period=? AND vanished_at IS NULL ORDER BY voucher_no`,
    [book, String(period).slice(5, 7)]);
  if (nums.length) {
    const set = new Set(nums.map(x => Number(x.n)));
    const max = Math.max(...set);
    const missing = [];
    for (let i = 1; i <= max; i++) if (!set.has(i)) missing.push(i);
    if (missing.length) {
      items.push({
        key: 'voucher_gap', severity: 'error', title: '凭证缺号（不允许月结）',
        detail: `共 ${nums.length} 张，缺号 ${missing.length} 个：${missing.slice(0, 12).join('、')}${missing.length > 12 ? ' …' : ''}`,
        hint: '凭证号必须连续，缺号不允许月结；按保号规则单张 update.do 改号补齐（禁止「凭证整理」，会整体乱号）',
        amountCents: null, list: missing,
      });
    }
  }

  // 8) 余额方向异常（SKILL audit_balance 口径：报告层级父级净额 + 科目正常方向）
  {
    const view = balanceView(rows);
    const abnormal = [];
    for (const [code, a] of Object.entries(view.agg)) {
      if (Math.abs(a.net) < 0.005) continue;
      if (/^[56]/.test(code)) continue;
      if (!view.isReportLevel(code)) continue;
      if (/^(2202|1122|222113|222115)/.test(code)) continue;   // 已有专项检查（ap_prepay / ar_advance / vat_prepaid / vat_pending）
      const nd = normalDir(code);
      if (nd === 'D' && a.net < -0.005) abnormal.push({ code, name: view.nmOf(code), bal: a.net, note: '资产类贷方净额' });
      else if (nd === 'C' && a.net > 0.005) abnormal.push({ code, name: view.nmOf(code), bal: a.net, note: '负债/权益类借方净额' });
    }
    if (abnormal.length) {
      items.push({
        key: 'dir_abnormal', severity: 'warn', title: '余额方向异常',
        detail: `${abnormal.length} 项：` + abnormal.slice(0, 6).map(x => `${x.code} ${fmtName(x.name).split(String.fromCharCode(92)).pop()} ${(x.bal / 100).toFixed(2)}`).join('、')
          + (abnormal.length > 6 ? ' …' : ''),
        hint: '体检口径（报告层级父级净额 + 科目正常方向）：资产类呈贷方 / 负债权益类呈借方；看是否漏计提或方向挂反，确认无误可勾选已处理',
        amountCents: abnormal.reduce((s, x) => s + x.bal, 0),
        list: abnormal,
      });
    }
  }

  // 9) 损益报告（终验③④：4103 本年利润承接 / 6401、6001 本期发生额双向报告）
  {
    const leaf = leafFn(rows);
    const codeRow = (code) => {
      const exact = rows.find(r => String(r.code) === code);
      if (exact) return exact;
      const sub = rows.filter(r => String(r.code).startsWith(code));
      if (!sub.length) return null;
      const leaves = sub.filter(r => leaf(String(r.code)));
      return {
        code, name: sub[0].name,
        dr: leaves.reduce((s, r) => s + (r.dr || 0), 0), cr: leaves.reduce((s, r) => s + (r.cr || 0), 0),
        endDr: leaves.reduce((s, r) => s + (r.endDr || 0), 0), endCr: leaves.reduce((s, r) => s + (r.endCr || 0), 0),
      };
    };
    const fmt1 = (code, label) => {
      const r = codeRow(code);
      if (!r) return `${code} ${label} 无余额行`;
      return `${code} ${fmtName(r.name)} 期末 借${((r.endDr || 0) / 100).toFixed(2)} 贷${((r.endCr || 0) / 100).toFixed(2)}｜本期 借${((r.dr || 0) / 100).toFixed(2)} 贷${((r.cr || 0) / 100).toFixed(2)}`;
    };
    items.push({
      key: 'pl_report', severity: 'info', title: '损益报告（4103 / 6401 / 6001）',
      detail: [fmt1('4103', '本年利润'), fmt1('6401', '主营业务成本'), fmt1('6001', '主营业务收入')].join('；'),
      hint: '终验③④报告项：核对本年利润承接与收入/成本本期发生额是否双向对上',
      amountCents: null,
    });
  }

  const states = {};
  for (const s of repo.all('SELECT item_key, done, note, updated_at FROM v3_closing_check_state WHERE book=? AND period=?', [book, period])) {
    states[s.item_key] = { done: !!s.done, note: s.note, updatedAt: s.updated_at };
  }
  for (const it of items) it.state = states[it.key] || { done: false };

  // 历史已审核月份（closing-steps.json#history.advisoryChecks）：未处理的 error/warn 只作「提示」，
  // 不计阻断/提醒、不影响通过判定（2026-12-29 梅园裁决：10 月前凭证已审核不可修改，只提示不阻断，问题在 10 月调整）。
  const histCfg = historyCfgOf(book);
  const advisory = !!(histCfg && histCfg.advisoryChecks === true
    && Array.isArray(histCfg.closedPeriods) && histCfg.closedPeriods.includes(period));
  if (advisory) {
    const note = String(histCfg.advisoryNote || '历史月份已审核：仅提示，不阻断');
    for (const it of items) {
      if (it.state.done) continue;
      if (it.severity !== 'error' && it.severity !== 'warn') continue;
      it.originalSeverity = it.severity;
      it.severity = 'info';
      it.advisory = true;
      it.advisoryNote = note;
    }
  }

  const summary = { error: 0, warn: 0, info: 0 };
  for (const it of items) summary[it.severity] = (summary[it.severity] || 0) + 1;

  const open = items.filter(i => !i.state.done);
  const openSummary = { error: 0, warn: 0, info: 0 };
  for (const it of open) openSummary[it.severity] = (openSummary[it.severity] || 0) + 1;

  return {
    book, label: bookLabel(book), period,
    prevPeriod: prevPeriods[0] || null,
    balanceRows: rows.length,
    items,
    summary,
    openSummary,
    pass: open.filter(i => i.severity !== 'info').length === 0,
  };
}

/** 多月矩阵：每格只出「未处理 error/warn 数」和是否通过 */
function matrix(book, from, to) {
  const ps = periods(book).filter(p => (!from || p >= from) && (!to || p <= to)).sort();
  const cells = [];
  for (const p of ps) {
    const r = checks(book, p);
    if (r.empty) { cells.push({ period: p, empty: true }); continue; }
    cells.push({
      period: p, empty: false, pass: r.pass,
      error: r.openSummary.error, warn: r.openSummary.warn, info: r.openSummary.info,
      total: r.items.length, done: r.items.filter(i => i.state.done).length,
    });
  }
  return { book, label: bookLabel(book), cells };
}

// ---------------- 结转执行记录（只读） ----------------
function hydrateRun(r) {
  const parse = (s, dft) => { try { return s ? JSON.parse(s) : dft; } catch (e) { return dft; } };
  return {
    id: r.id, book: r.book, label: bookLabel(r.book), period: r.period,
    status: r.status,
    requested: parse(r.requested_json, []),
    steps: parse(r.steps_json, []),
    preflight: parse(r.preflight_json, null),
    created: parse(r.created_json, []),
    beforeCount: parse(r.before_json, null) ? parse(r.before_json, []).length : null,
    afterCount: parse(r.after_json, null) ? parse(r.after_json, []).length : null,
    message: r.message,
    startedAt: r.started_at, finishedAt: r.finished_at,
  };
}

function execRuns(book, period, limit = 20) {
  const where = ['1=1'], args = [];
  if (book) { where.push('book=?'); args.push(book); }
  if (period) { where.push('period=?'); args.push(period); }
  args.push(Math.min(100, Number(limit) || 20));
  return rt().repo.all(`SELECT * FROM v3_closing_run WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, args)
    .map(hydrateRun);
}

function readExecRun(id) {
  const r = rt().repo.get('SELECT * FROM v3_closing_run WHERE id=?', [id]);
  return r ? hydrateRun(r) : null;
}

module.exports = { checks, matrix, periods, bookLabel, execRuns, readExecRun };
