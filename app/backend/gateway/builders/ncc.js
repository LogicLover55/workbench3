'use strict';
/**
 * NCC 凭证报文（纯函数，不联网）。
 *  - specFromDraft：按 3.0 规则把凭证草稿（voucher_draft.lines_json，整数分）组成写入 spec；
 *    科目 PK / 辅助档案只取本地 ncc_ref 缓存（并行期禁止实时查 NCC），查不到即阻断，不猜。
 *  - buildInsertBody：spec → insert.do 请求体，字段与 2.1 lib/ncc/insert.js#buildInsertBody 逐字段一致；
 *    金额全程整数分，只在最后格式化成 '123.40'。依赖 NCC 会话配置的字段（制单人 PK、币种 PK、汇率类型、paraInfo）
 *    在 dry-run 中以占位符表示，由真实适配器在发送前填入（不读取会话文件）。
 *  - verifyVoucher：写后回读的逐字段比对（pk/期间/凭证号/借贷合计/摘要/分录行），零容差。
 */
const { GatewayError, centsToStr, centsToNumStr, assertCents } = require('../util');
const { roleOfCode } = require('../../domain/rules/subjectRole');
const { leafSideIssues } = require('../../domain/rules/voucher');

const PLACEHOLDER = {
  user: { pk: '<NCC会话:user.pk>', name: '<NCC会话:user.name>' },
  currtype: '<NCC会话:currtype>',
  exratetype2: '<NCC会话:exratetype2>',
  paraInfo: '<NCC会话:parainfo.json>',
  busiactionSave: '<NCC会话:busiactionSave>',
};

// 2026-12-23 收口：客商辅助自动补全的名称/科目范围改读 config/rules/voucher-render.json（不再硬编码公司名与科目码）
const KIND_BY_CODE = { '0004': 'counterparty', bz: 'team', '0002': 'person', '0010': 'project' };
const REF_TYPE = { person: 'staff', counterparty: 'customer', team: 'team', project: 'project' };
const normName = s => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '');

/** 读本地 ncc_ref 的只读查询器（db 为只读连接） */
function createRefs(db) {
  const subj = db.prepare("SELECT pk, name FROM v3_ncc_ref WHERE ref_type='subject' AND book=? AND code=?");
  const auxdef = db.prepare("SELECT payload_json FROM v3_ncc_ref WHERE ref_type='auxdef' AND book=? AND code=?");
  const aux = db.prepare('SELECT payload_json FROM v3_ncc_ref WHERE ref_type=? AND (code=? OR name=?)');
  // 2026-12-11：精确查不到时整类过一遍（归一化同名兜底，见 aux()）
  const auxAll = db.prepare('SELECT payload_json FROM v3_ncc_ref WHERE ref_type=?');
  return {
    subject: (book, code) => subj.get(book, String(code)) || null,
    requireFor(book, code) {
      const r = auxdef.get(book, String(code));
      if (!r || !r.payload_json) return [];
      try { return JSON.parse(r.payload_json).map(x => KIND_BY_CODE[x.code] || ('aux:' + x.code)); } catch (e) { return []; }
    },
    aux(kind, name) {
      const nm = String(name || '').trim();
      if (!nm) return null;
      const pick = rows => {
        for (const r of rows) {
          try { const p = JSON.parse(r.payload_json); if (p && normName(p.m_checkvaluename) === normName(nm)) return p; } catch (e) { /* 坏缓存跳过 */ }
        }
        return null;
      };
      // 档案名判定口径是 NFKC + 去空白（2.1 normName）：只差全/半角括号、空白算同一条。
      // 实务案例：草稿「示例建设有限公司」vs NCC 档案「示例建设有限公司」。
      return pick(aux.all(REF_TYPE[kind], nm, nm)) || pick(auxAll.all(REF_TYPE[kind]));
    },
  };
}

function projectNameOf(book) {
  if (!book) return null;
  if (book.auxProject) return String(book.auxProject).trim();
  if (book.yishui && book.yishui.proName) return String(book.yishui.proName).trim();
  if (book.ncc && book.ncc.name) return String(book.ncc.name).replace(/[-－]基准账簿$/, '').trim();
  return null;
}

/**
 * 草稿 → 写入 spec（3.0 规则）
 * @returns {{spec:object|null, blockers:string[], warnings:string[], auxAutoFilled:string[]}}
 */
function specFromDraft(draft, { cfg, refs, docs = [] }) {
  const blockers = []; const warnings = []; const auxAutoFilled = [];
  const book = (cfg.books.books || []).find(b => b.key === draft.book);
  if (!book) return { spec: null, blockers: [`账簿 ${draft.book} 不在 books.json`], warnings, auxAutoFilled };
  if (!book.ncc || !book.ncc.orgPk || !book.ncc.voucherTypePk) blockers.push(`账簿 ${draft.book} 未配置 NCC 写入参数（books.json → ncc.orgPk/orgPkV/voucherTypePk）`);
  if (!draft.voucher_date) blockers.push('缺少制单日期');
  let lines = [];
  try { lines = JSON.parse(draft.lines_json || '[]'); } catch (e) { blockers.push('草稿分录 JSON 损坏'); }
  if (!lines.length) blockers.push('草稿没有分录');
  const CF = (cfg.rules.cashflow && cfg.rules.cashflow.items) || {};
  const VR = (cfg.rules && cfg.rules.voucherRender) || {};
  const auxName = VR.internalCounterparty;
  const auxSubjects = new Set(VR.auxCounterpartySubjects || []);
  const rows = [];
  for (const l of lines) {
    if (!Number.isInteger(l.amountCents)) { blockers.push(`分录 ${l.no} 金额不是整数分`); continue; }
    const s = refs.subject(draft.book, l.subjectCode);
    if (!s || !s.pk) { blockers.push(`科目 ${l.subjectCode} 在账簿 ${draft.book} 本地没有档案编码，请先同步科目或补辅助档案`); continue; }
    const row = { summary: l.summary || draft.summary || '', code: String(l.subjectCode), pk: s.pk, match: s.name || l.subjectName || '' };
    if (l.side === 'debit') row.debitCents = l.amountCents; else row.creditCents = l.amountCents;
    const a = Object.assign({}, l.aux || {});
    for (const k of refs.requireFor(draft.book, l.subjectCode)) {
      if (k.startsWith('aux:') || a[k]) continue;
      if (k === 'team') a.team = teamFromDoc(docs[0] || {});
      else if (k === 'project') { const v = projectNameOf(book); if (v) a.project = v; }
    }
    if (auxSubjects.has(String(l.subjectCode)) && !a.counterparty) { a.counterparty = auxName; if (!auxAutoFilled.includes(String(l.subjectCode))) auxAutoFilled.push(String(l.subjectCode)); }
    const names = []; const payload = [];
    for (const kind of ['person', 'counterparty', 'team', 'project']) {
      if (!a[kind]) continue;
      const p = refs.aux(kind, a[kind]);
      if (!p) blockers.push(`${{ person: '人员', counterparty: '客商', team: '班组', project: '项目' }[kind]}档案「${a[kind]}」本地没有精确同名档案，需要人工确认；可先到 设置 → 补辅助档案 查询补全`);
      else { names.push(a[kind]); payload.push(p); }
    }
    if (names.length) { row.aux = names; row.auxPayload = payload; }
    const cfItem = l.cf ? CF[l.cf] : null;
    if (l.cf && !cfItem) blockers.push(`现金流项目「${l.cf}」未在 cashflow.json 登记`);
    if (cfItem) {
      const inflow = cfItem.inflow === true;
      const sideOk = inflow ? l.side === 'credit' : l.side === 'debit';
      if (!sideOk) blockers.push(inflow
        ? `F-001：现金流「${cfItem.item}」是收到的现金，必须挂在贷方科目行，${l.subjectCode} 是借方`
        : `F-001：现金流「${cfItem.item}」只能挂借方科目行，${l.subjectCode} 是贷方`);
      else {
        row.cf = { item: cfItem.item, pk: cfItem.pk, code: l.cf, inflow, side: l.side };
        if (l.cfAmountCents != null && Math.abs(l.cfAmountCents) !== Math.abs(l.amountCents)) row.cf.amountCents = Math.abs(l.cfAmountCents);
        if (cfItem.verified === false) warnings.push(`F-234：现金流项目 ${l.cf} PK 为推断值（verified=false），写入后须回看卡片`);
      }
    }
    rows.push(row);
  }
  // 现金流分析额 = 货币资金贷方合计（2.1 同口径，按借方顺序逐行填满，不按比例）
  const cfCode = (lines.find(l => l.cf) || {}).cf || null;
  if (cfCode && CF[cfCode] && rows.length === lines.length) {
    const pay = rows.filter(r => r.creditCents != null && String(r.code) === '100501').reduce((s, r) => s + r.creditCents, 0);
    const cur = lines.reduce((s, l) => s + (l.cf ? (l.cfAmountCents != null ? Math.round(l.cfAmountCents) : (l.side === 'debit' ? l.amountCents : 0)) : 0), 0);
    if (pay > 0 && cur !== pay) {
      let left = pay;
      lines.forEach((l, i) => {
        const r = rows[i];
        if (!r || r.debitCents == null) return;
        if (r.debitCents <= 0 || left <= 0) { delete r.cf; return; }
        const take = Math.min(left, r.debitCents);
        r.cf = { item: CF[cfCode].item, pk: CF[cfCode].pk };
        if (take !== r.debitCents) r.cf.amountCents = take;
        left -= take;
      });
      if (left > 0) blockers.push(`现金流 ${centsToStr(pay)} 元无法全部分摊到借方科目（还差 ${centsToStr(left)}）`);
    }
  }
  // 2026-12-11（DR-NH-202612-013 实证）：现金流分析不匹配 NCC 会拒「现金流量本币金额分析错误」。
  // 2026-12-22：校验口径从「必须有货币资金贷方行（只适用付款）」扩为净额一致（同时覆盖收款）：
  //   现金流净额＝贷方行挂的收到现金 − 借方行挂的支付现金；货币资金净额＝货币资金科目借方 − 贷方。
  //   付款（借费用 QAW / 贷银行）与收款（借银行+管理费 QAW / 贷应收 QAS）两边都相等；013 代付（借 QAW / 贷 11220307，无货币资金）两边不等，照旧拦截。
  if (rows.some(r => r.cf)) {
    const SR = (cfg.rules && cfg.rules.subjectRole) || {};
    const fundRole = SR.fundRole || 'fund';
    const moneyNet = rows.reduce((s, r) => (roleOfCode(r.code, cfg.rules) === fundRole ? s + (r.debitCents || 0) - (r.creditCents || 0) : s), 0);
    const cfNet = rows.reduce((s, r) => {
      if (!r.cf) return s;
      const amtC = r.cf.amountCents != null ? r.cf.amountCents : (r.debitCents != null ? r.debitCents : r.creditCents);
      return s + (r.creditCents != null ? amtC : -amtC);
    }, 0);
    if (cfNet !== moneyNet) {
      const cfNames = [...new Set(rows.filter(r => r.cf).map(r => r.cf.item))].join('、');
      const creditDesc = rows.filter(r => r.creditCents != null).map(r => `${r.code}${r.match ? ' ' + r.match : ''}`).join('、') || '（无贷方行）';
      blockers.push(`F-235：现金流「${cfNames}」分析净额 ${centsToStr(cfNet)} 与货币资金净额 ${centsToStr(moneyNet)} 不一致（现金流净额＝贷方挂的收到现金−借方挂的支付现金；货币资金净额＝货币资金科目借方−贷方）。本凭证贷方只有 ${creditDesc}，NCC 会报「现金流量本币金额分析错误」。若是代付/冲往来（资金没有实际收付），请把该行的现金流项目改成「无」再写入；确实现金收付则检查货币资金科目。`);
    }
  }
  // 2026-12-30：应付账款末级方向（voucher-check.json#leafSideRule）——付款借付款额 / 结算贷结算额，反向即串科目；网关写入前阻断
  const leafBad = leafSideIssues(lines, cfg.rules);
  if (leafBad.length) {
    const leafMsg = leafBad.slice(0, 4).map(x => `第 ${x.lineNo} 行 ${x.code} ${x.side === 'debit' ? '借方' : '贷方'}应为「${x.expectName}」(${x.expected})，实为「${x.actualName}」(${x.actual})`).join('；');
    blockers.push(`F-LEAF：应付账款末级科目方向串了（${leafMsg}）。付款凭证借方记付款额、结算凭证贷方记结算额，不能记到另一个末级；如确为退款/红字冲回，请在摘要注明。`);
  }
  const debit = rows.reduce((s, r) => s + (r.debitCents || 0), 0);
  const credit = rows.reduce((s, r) => s + (r.creditCents || 0), 0);
  if (rows.length && debit !== credit) blockers.push(`借贷不平：借 ${centsToStr(debit)} ≠ 贷 ${centsToStr(credit)}（容差 0）`);
  const spec = {
    date: draft.voucher_date,
    book: { pk: book.pk, name: book.ncc ? (book.ncc.name || book.label) : book.label, orgPk: book.ncc && book.ncc.orgPk, orgPkV: book.ncc && book.ncc.orgPkV, voucherTypePk: book.ncc && book.ncc.voucherTypePk, ...(book.ncc && book.ncc.corpPk ? { corpPk: book.ncc.corpPk } : {}) },
    voucher: { id: draft.draft_no, summary: draft.summary || (lines[0] && lines[0].summary) || '', att: draft.attachment == null ? null : Number(draft.attachment), rows },
  };
  return { spec, blockers, warnings, auxAutoFilled };
}

function teamFromDoc(doc) {
  const t = String((doc && doc.title) || '');
  const parts = t.split('-').map(s => s.trim());
  const cp = String((doc && doc.counterparty) || '').trim();
  if (cp) { const i = parts.indexOf(cp); if (i > 0 && parts[i - 1]) return parts[i - 1]; }
  const m = t.match(/(未确认|未确定)/);
  return m ? m[1] : '未确认';
}

/** spec 自检：组包前必须拒绝的情形（2.1 insert.js 的 NaN/借贷不平 + F-001/F-002） */
function checkSpec(spec) {
  const out = [];
  const v = spec && spec.voucher;
  if (!v || !Array.isArray(v.rows) || !v.rows.length) return ['voucher.rows 为空'];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(spec.date || ''))) out.push(`制单日期格式应为 YYYY-MM-DD：${spec.date}`);
  let d = 0; let c = 0;
  v.rows.forEach((r, i) => {
    const hasD = r.debitCents != null; const hasC = r.creditCents != null;
    if (hasD === hasC) out.push(`第 ${i + 1} 行必须且只能有借方或贷方`);
    const amt = hasD ? r.debitCents : r.creditCents;
    if (!Number.isInteger(amt)) out.push(`第 ${i + 1} 行金额不是整数分`);
    else if (hasD) d += amt; else c += amt;
    if (!r.pk) out.push(`第 ${i + 1} 行缺科目 PK`);
    if (r.cf) {
      if (r.cf.inflow === true && hasD) out.push(`F-001：第 ${i + 1} 行借方不得挂收到的现金项目（应挂在贷方行）`);
      if (r.cf.inflow !== true && !hasD) out.push(`F-001：第 ${i + 1} 行贷方不得挂现金流`);
      if (r.cf.amountCents != null && (!Number.isInteger(r.cf.amountCents) || Math.abs(r.cf.amountCents) > Math.abs(amt))) out.push(`F-002：第 ${i + 1} 行现金流分析额不得大于分录金额`);
    }
    if (Array.isArray(r.auxPayload) && r.auxPayload.some(a => !a || !a.m_pk_checktype)) out.push(`第 ${i + 1} 行辅助核算报文不完整`);
  });
  if (d !== c) out.push(`借贷不平衡：${centsToStr(d)} != ${centsToStr(c)}`);
  return out;
}

/** spec → insert.do 请求体（与 2.1 insert.js 逐字段一致；ctx 缺省为 dry-run 占位符） */
function buildInsertBody(spec, ctx = PLACEHOLDER) {
  const bad = checkSpec(spec);
  if (bad.length) throw new GatewayError('BAD_PAYLOAD', bad.join('；'), { blockers: bad });
  const dateStr = spec.date; const dt = dateStr + ' 16:00:00'; const period = dateStr.slice(5, 7);
  const v = spec.voucher; const b = spec.book;
  const debit = v.rows.reduce((s, r) => s + (r.debitCents || 0), 0);
  const credit = v.rows.reduce((s, r) => s + (r.creditCents || 0), 0);
  const org = { pk_unit: b.orgPk, pk_unit_v: b.orgPkV, corp_pk: b.corpPk || null };
  const vouchertype = { value: b.voucherTypePk, display: '记账凭证' };
  return {
    showUnit: false, details: null, voucherkind: { value: '' },
    pk_accountingbook: { display: b.name || '', value: b.pk },
    pk_org: { value: org.pk_unit }, pk_org_v: { value: org.pk_unit_v },
    adjustperiod: { display: '', value: '' },
    prepareddate: { value: dt, showDrag: false, actived: false },
    period: { display: dateStr.slice(0, 7), value: period },
    pk_vouchertype: vouchertype,
    num: { display: '', value: '0' },
    attachment: { display: '', value: v.att != null ? String(v.att) : null },
    pk_exratetype2: ctx.exratetype2,
    quantityflag: { value: false }, isdifflag: { value: false }, adjustflag: { value: false },
    freevalue1: {}, freevalue2: {}, freevalue3: {}, freevalue4: {},
    pk_prepared: { display: ctx.user.name, value: ctx.user.pk },
    pk_casher: {}, pk_checked: {}, pk_manager: {},
    creator: { display: ctx.user.name, value: ctx.user.pk },
    creationtime: { value: dt }, modifier: {}, modifiedtime: {},
    pk_system: { display: '总账', value: 'GL' },
    signdate: {}, signflag: { value: false }, checkeddate: {}, tallydate: {},
    totaldebit: { value: centsToStr(debit) }, totalcredit: { value: centsToStr(credit) },
    explanation: { value: v.summary || (v.rows || []).map(r => r.summary).find(Boolean) || '' },
    totaldebitgroup: { value: centsToStr(debit) }, totalcreditgroup: { value: centsToStr(credit) },
    totaldebitglobal: { value: centsToStr(debit) }, totalcreditglobal: { value: centsToStr(credit) },
    remark: {},
    hasCashflowModified: { value: v.rows.some(r => r.cf) },
    paraInfo: ctx.paraInfo,
    detailindex: { value: String(v.rows.length) },
    autoParallel: { value: 'N' },
    oldnum: '1',
    free10: 'VOUCHERNEWADD',
    mdetails: v.rows.map((r, i) => mkRow(i + 1, r, dt, org, b, ctx)),
  };
}

function mkRow(idx, r, dt, org, b, ctx) {
  const dir = r.debitCents != null ? 'D' : 'C';
  const cents = dir === 'D' ? r.debitCents : r.creditCents;
  const amount = centsToStr(cents);
  const row = {
    excrate2: '1.00', excrate3: '0.00000000', excrate4: '0.00000000',
    explanation: r.summary, direction: dir, detailindex: String(idx),
    pk_unit: org.corp_pk || org.pk_unit, pk_unit_v: org.pk_unit_v,
    pk_accasoa: r.pk, accsubjname: r.match || r.name || r.code,
    pk_currtype: ctx.currtype, amount,
    verifydate: dt, groupmode: true, globalmode: true, roundtype: '4', orgroundtype: '4', priceroundtype: '4',
    orgcurrtype: ctx.currtype, groupcurrtype: ctx.currtype, globalcurrtype: ctx.currtype,
    maxconverr: '0.10000000', busidate: dt,
    pk_accountingbook: b.pk, prepareddate: dt,
    detailIndex: String(idx), currinfo: ctx.currtype,
  };
  if (dir === 'D') { row.localdebitamount = amount; row.localcreditamount = '0.00'; } else { row.localcreditamount = amount; row.localdebitamount = '0.00'; }
  if (Array.isArray(r.auxPayload) && r.auxPayload.length) row.ass = r.auxPayload;
  row.accsubjcashtype = r.cf ? '0' : (r.cashacct || '0');
  row.cashtype = dt.slice(0, 10);
  if (r.cf) {
    const amtC = r.cf.amountCents != null ? r.cf.amountCents : cents;
    assertCents(amtC, '现金流分析额');
    const isD = dir === 'D';
    // 2026-12-22：现金流分析金额按方向取正数（松岭 07期12号/09期31号/10期25号实抓：贷方 QAS occamount/localamount 均为正，
    // 方向由 direct=贷 与 localcreditamount/creditamount 表达）。支付类只挂借方，本分支数值不变。
    const occC = amtC;
    const occDisp = centsToStr(occC);
    const z = { display: '0', value: '0', scale: '2' };
    const val = { display: amount, value: centsToNumStr(amtC), scale: '2' };
    row.cashflow = [{
      pk_innercorp: { display: '', value: '', scale: '0' },
      pk_cashflow_main: { display: r.cf.item, value: r.cf.pk, scale: '0' },
      occamount: { display: occDisp, value: centsToNumStr(occC), scale: '2' },
      globalcreditamount: z,
      localcreditamount: isD ? z : val,
      pk_currtype: { display: '人民币', value: ctx.currtype, scale: '0' },
      direct: { display: isD ? '借' : '贷', value: isD ? '借' : '贷', scale: '0' },
      pk_unit: { display: '', value: org.pk_unit, scale: '0' },
      localdebitamount: isD ? val : z,
      globaldebitamount: z,
      debitamount: isD ? val : z,
      groupdebitamount: z,
      pk_cashflow_ass: { display: '', value: '', scale: '0' },
      localamount: { display: occDisp, value: centsToNumStr(occC), scale: '2' },
      pk_liabilitycenter: { display: '', value: '', scale: '0' },
      groupamount: { display: '', value: '0', scale: '2' },
      globalamount: { display: '', value: '0', scale: '2' },
      groupcreditamount: z,
      detailindex: { value: String(idx) },
      pk_accasoa: { display: r.match || r.name || r.code, value: r.pk, scale: '0' },
      creditamount: isD ? z : val,
      detailno: { value: String(idx) },
    }];
    if (r.assid) row.cashflow[0].assid = r.assid;
  }
  return row;
}

/** 删除凭证请求（NCC 删除会导致后续凭证重排，网关登记为高危动作） */
function buildDeleteBody(p) {
  return { pk_accountingbook: p.bookPk, pk_voucher: p.pkVoucher, period: p.period, num: String(p.voucherNo), ts: p.ts || null };
}

const toCents = s => { const n = String(s == null ? '' : s).trim(); if (!/^-?\d+(\.\d{1,2})?$/.test(n)) return null; const neg = n.startsWith('-'); const [i, f = ''] = n.replace('-', '').split('.'); const c = Number(i) * 100 + Number((f + '00').slice(0, 2)); return neg ? -c : c; };

/**
 * 写后回读校验：readback = { pk_voucher, period, num, totalDebit, totalCredit, explanation, details:[{direction, amount, pk_accasoa, explanation}] }
 * 金额按整数分严格相等（零容差）。
 * opts.detailCount：写入响应自带的 details 行数。voucherQuery.do 不带明细参数时 details 为空，
 *   此时分录行数按 opts.detailCount 核对（2.1 insert.js 就是比响应里的 details 行数），
 *   并在结果里如实注明"行数按写入响应核对、明细未逐行回读"，不冒充已逐行核对。
 */
function verifyVoucher(spec, readback, expectPk, opts = {}) {
  const diffs = [];
  const notes = [];
  if (!readback) return { ok: false, diffs: [{ field: 'voucher', expect: '存在', actual: '回读不到' }], notes };
  const body = buildInsertBody(spec);
  const eq = (field, expect, actual) => { if (String(expect) !== String(actual)) diffs.push({ field, expect, actual }); };
  if (expectPk) eq('pk_voucher', expectPk, readback.pk_voucher);
  eq('period', body.period.value, String(readback.period || '').padStart(2, '0'));
  eq('totaldebit(分)', toCents(body.totaldebit.value), toCents(readback.totalDebit));
  eq('totalcredit(分)', toCents(body.totalcredit.value), toCents(readback.totalCredit));
  eq('explanation', body.explanation.value, readback.explanation);
  const det = Array.isArray(readback.details) ? readback.details : null;
  if (det) {
    eq('分录行数', body.mdetails.length, det.length);
    body.mdetails.forEach((m, i) => {
      const d = det[i]; if (!d) return;
      eq(`第${i + 1}行方向`, m.direction, d.direction);
      eq(`第${i + 1}行金额(分)`, toCents(m.amount), toCents(d.amount));
      eq(`第${i + 1}行科目PK`, m.pk_accasoa, d.pk_accasoa);
      eq(`第${i + 1}行摘要`, m.explanation, d.explanation);
    });
  } else if (Number.isInteger(opts.detailCount) && opts.detailCount > 0) {
    eq('分录行数', body.mdetails.length, opts.detailCount);
    notes.push('回读未返回分录明细（voucherQuery.do 默认不返），行数按写入响应 details 核对；明细行内容未逐行回读');
  } else {
    diffs.push({ field: '分录行数', expect: body.mdetails.length, actual: '回读无明细且无写入响应行数' });
  }
  if (!readback.num || String(readback.num) === '0') diffs.push({ field: 'num', expect: '>0', actual: readback.num });
  return { ok: diffs.length === 0, diffs, notes };
}

module.exports = { specFromDraft, buildInsertBody, buildDeleteBody, checkSpec, verifyVoucher, createRefs, projectNameOf, teamFromDoc, toCents, PLACEHOLDER };
