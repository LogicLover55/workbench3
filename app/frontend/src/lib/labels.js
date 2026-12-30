// 纯函数：文案解析（字典来自 GET /api/meta/labels，本文件不保存任何状态文案）
//   找不到时显示原码（不吞信息、不显示“未知”），与 2.1 约定一致

const TONES = new Set(['ok', 'warn', 'danger', 'muted', 'info']);
const tone = t => (TONES.has(t) ? t : 'muted');

/**
 * @param {object|null} L  /api/meta/labels 的 data
 * @param {'status'|'action'|'exception'|'yishui'|'flag'|'draft'|'processType'|'invoiceType'|'role'} kind
 * @param {string|number|null} code
 * @returns {{label:string, tone:string, code:string|null, known:boolean, blocking?:boolean, flagKind?:string}}
 */
export function resolveLabel(L, kind, code) {
  const empty = (L && L.defaults && L.defaults.empty) || '--';
  if (code === null || code === undefined || code === '') return { label: empty, tone: 'muted', code: null, known: false };
  const c = String(code);
  const raw = { label: (L && codeText(L, c)) || c, tone: 'muted', code: c, known: false };   // 字典外的码：先按界面字段字典转中文，仍转不了才显示原码
  if (!L) return raw;
  switch (kind) {
    case 'status': {
      const s = L.status && L.status[c];
      return s ? { label: s.label, tone: tone(s.severity), code: c, known: true } : raw;
    }
    case 'action': {
      const a = L.actions && L.actions[c];
      return a ? { label: a.label, tone: 'info', code: c, known: true } : raw;
    }
    case 'exception': {
      const x = L.exceptionType && L.exceptionType[c];
      return x ? { label: x.label, tone: 'danger', code: c, known: true } : { ...raw, tone: 'danger' };
    }
    case 'yishui': {
      const y = L.yishui && L.yishui[c];
      if (!y) return raw;
      const t = (L.yishuiCertified || []).includes(c) ? 'ok' : ((L.yishuiSubmitted || []).includes(c) ? 'info' : 'warn');
      return { label: y.label, tone: t, code: c, known: true };
    }
    case 'flag': {
      const f = L.flags && L.flags[c];
      return f ? { label: f.label, tone: tone(f.severity), code: c, known: true, blocking: !!f.blocking, flagKind: f.kind } : raw;
    }
    case 'draft': {
      const d = L.draftStatus && L.draftStatus[c];
      return d ? { label: d, tone: c === 'exception' ? 'danger' : 'muted', code: c, known: true } : raw;
    }
    case 'processType': {
      const p = L.processType && L.processType[c];
      return p ? { label: p, tone: 'muted', code: c, known: true } : raw;
    }
    case 'invoiceType': {
      const p = L.invoiceType && L.invoiceType[c];
      return p ? { label: p, tone: 'muted', code: c, known: true } : raw;
    }
    case 'role': {
      const p = L.roles && L.roles[c];
      return p ? { label: p, tone: 'muted', code: c, known: true } : raw;
    }
    default: return raw;
  }
}

/** 行上的“新增状态”标记（范围外·不处理 / 待补抓销方税号 / OA 金额待补抓表单）：只收字典里登记过的码 */
export function rowFlags(row, L) {
  const flags = (L && L.flags) || {};
  const out = new Set();
  if (!row || typeof row !== 'object') return [];
  const add = c => { if (c !== null && c !== undefined && Object.prototype.hasOwnProperty.call(flags, String(c))) out.add(String(c)); };
  for (const k of ['flags', 'marks', 'blockers']) {
    const v = row[k];
    if (Array.isArray(v)) v.forEach(x => add(x && typeof x === 'object' ? (x.code || x.flag || x.type) : x));
  }
  for (const k of ['flag', 'matchStatus', 'match_status', 'matchFlag', 'scope', 'business_scope', 'businessScope', 'exception_type', 'exceptionType', 'blockCode']) add(row[k]);
  for (const code of Object.keys(flags)) if (row[code] === true) out.add(code);
  // P3 发票行的 3.0 匹配结果（matchV3）：范围外 / 待补抓销方税号
  const mv = row.matchV3 || row.match_v3;
  if (mv && typeof mv === 'object') {
    add(mv.status);
    for (const [code, f] of Object.entries(flags)) {
      if (f.kind === 'out_of_scope' && mv.outOfScope === true) out.add(code);
      if (f.kind === 'seller_tax_pending' && mv.pendingSellerTax === true && code === Object.keys(flags).find(k => flags[k].kind === 'seller_tax_pending')) out.add(code);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// P4 二次修订（11-26 11:45）：界面英文全部转中文——接口字段名（对象键）与代码值的显示文字
//   字典来自 /api/meta/labels#fieldNames（config/ui-field-names.json）：fields 整键 → tokens 逐词拼接；
//   代码值先查已有字典（状态 / 标记 / 异常 / 动作 / 流程类型 / 草稿 / 角色 / 易税状态），再查 codes、账簿名、复合码（a:b）、逐词拼接。
// ---------------------------------------------------------------------------
const FN = L => (L && L.fieldNames) || null;
const CJK = /[\u3400-\u9fff]/;
const CODE_LIKE = /^[A-Za-z][A-Za-z0-9_.:\-]*$/;

/** 字段名拆词：snake / kebab / 点号 / 驼峰 */
export function splitWords(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[_\-.:\s]+/).filter(Boolean).map(t => t.toLowerCase());
}
const snake = key => splitWords(key).join('_');

/** 字段名 → 中文；译不出返回 null（中文键、纯数字键原样返回） */
export function fieldLabel(L, key) {
  const f = FN(L); const k = String(key == null ? '' : key);
  if (!k) return null;
  if (CJK.test(k) || /^[\d.\-]+$/.test(k)) return k;
  if (!f) return null;
  if (f.fields && f.fields[k]) return f.fields[k];
  const sk = snake(k);
  if (f.fields && f.fields[sk]) return f.fields[sk];
  const out = [];
  for (const t of splitWords(k)) {
    if (/^\d+$/.test(t)) { out.push(t); continue; }
    const v = f.tokens && f.tokens[t];
    if (v === undefined) return null;
    out.push(v);
  }
  const s = out.join('');
  return s || null;
}
/** 界面用字段名：译不出显示「其他字段」，不显示英文
 *   11-26 13:38：金额键（*Cents / *_cents / cents）界面一律按元显示（Money），字段名去掉「（分）」后缀，避免「金额（分）」配元值 */
export function fieldName(L, key) {
  const n = fieldLabel(L, key) || (FN(L) && FN(L).unknownField) || '其他字段';
  return /(^cents$|Cents$|_cents$)/.test(String(key)) ? n.replace(/\s*[（(]分[）)]\s*$/, '') : n;
}

const pickLabel = v => (v == null ? null : (typeof v === 'string' ? v : (v.label || null)));
/** 代码值 → 中文；译不出返回 null */
export function codeText(L, code) {
  const c = String(code == null ? '' : code);
  if (!c || !L || !FN(L)) return null;
  const f = FN(L);
  if (f.codes && f.codes[c]) return f.codes[c];
  for (const k of ['status', 'flags', 'exceptionType', 'actions', 'processType', 'draftStatus', 'roles', 'yishui']) {
    const v = pickLabel(L[k] && L[k][c]); if (v) return v;
  }
  if (f.books && f.books[c]) return f.books[c];
  if (/[:]/.test(c)) {
    const parts = c.split(':').map(p => (/^[\d\-]+$/.test(p) ? p : (codeText(L, p) || fieldLabel(L, p))));
    if (parts.every(Boolean)) return parts.join('·');
  }
  return fieldLabel(L, c);
}

/** 单元格 / 字段值显示：形如代码的英文值（含小写字母、无空格无中文）转中文；单据号等大写编码与普通文本原样 */
export function displayText(L, v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (/^[{[]/.test(s) && /[}\]]$/.test(s)) { try { const o = JSON.parse(s); if (o && typeof o === 'object') return objectText(L, o); } catch (e) { /* 不是 JSON，按普通文本 */ } }
  if (s.includes('|') && !/\s/.test(s)) return s.split('|').map(p => displayText(L, p)).join('|');   // 复合键（如 来源|单号|账簿）逐段转
  if (!s || !CODE_LIKE.test(s) || !/[a-z]/.test(s) || /^[A-Z0-9()\-]+$/.test(s)) return v;
  return codeText(L, s) || v;
}

/** 对象 / 数组值 → 中文摘要文本（详情抽屉字段区用；不出 JSON 英文键） */
export function objectText(L, v, depth = 0, max = 400) {
  const cut = s => (s.length > max ? s.slice(0, max) + '…' : s);
  if (v === null || v === undefined || v === '') return '--';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v !== 'object') return String(displayText(L, v));
  if (Array.isArray(v)) {
    if (!v.length) return '无';
    if (v.every(x => x === null || typeof x !== 'object')) return cut(v.map(x => objectText(L, x, depth + 1, max)).join('、'));
    return `共 ${v.length} 条`;
  }
  const ent = Object.entries(v).filter(([k]) => !k.startsWith('_'));
  if (!ent.length) return '无';
  if (depth >= 2) return `${ent.length} 项`;
  const fn = FN(L);
  return cut(ent.map(([k, x]) => `${fieldLabel(L, k) || codeText(L, k) || (x && typeof x === 'object' && !Array.isArray(x) && pickLabel(x)) || (fn && fn.unknownField) || '其他字段'}：${objectText(L, x, depth + 1, max)}`).join('；'));
}

// ---------------------------------------------------------------------------
// P4 三次修订（11-26 13:38）：详情抽屉字段表——不再把整段对象拼成「键：值；键：值」一行
//   kvModel：对象 → 分组的两列字段表模型（标签｜值）；嵌套对象各成一组，对象数组成小表；金额键交 Money（按元），空值 --；
//   代码值（易税状态 / 票种 / 流程类型等，键在 fieldNames.codeKinds 登记）显示中文名，原码放在悬停提示里。
//   形式发票（T0）销方为空 → ui.formalNoSellerLabel（「无销方（形式发票）」），列表与抽屉共用 sellerText。
// ---------------------------------------------------------------------------
const MONEY_KEY = /(^cents$|Cents$|_cents$)/;
const EMPTY = L => (L && L.defaults && L.defaults.empty) || '--';

/** 字段键 → 代码字典种类（yishui / invoiceType / processType / status …）；未登记 → null */
export function codeKindOf(L, key) {
  const ck = (FN(L) && FN(L).codeKinds) || {};
  const k = String(key == null ? '' : key);
  return ck[k] || ck[snake(k)] || null;
}
/** 代码值显示：{ text: 中文名, raw: 原码, title: 悬停提示 }；不是登记过的代码键 → null */
export function codeLabel(L, key, v) {
  const kind = codeKindOf(L, key);
  if (!kind || v === null || v === undefined || v === '') return null;
  const r = resolveLabel(L, kind, v);
  return { text: r.label, raw: String(v), title: `原码：${v}`, tone: r.tone, known: r.known };
}

const ui = L => (L && L.ui) || {};
/** 是否形式发票（票种在 ui.formalInvoiceTypes，来自 invoice-match.json#formal.invoiceTypes） */
export function isFormalInvoice(L, row) {
  const t = row ? (row.invoiceType ?? row.invoice_type ?? row.inv_type ?? row.invType) : null;
  return t != null && (ui(L).formalInvoiceTypes || []).map(String).includes(String(t));
}
const SELLER_KEYS = ['sellerName', 'seller_name', 'seller'];
const isEmptySeller = (L, v) => v === null || v === undefined || String(v).trim() === '' || (ui(L).emptySellerValues || []).includes(String(v).trim());
/** 销方显示文字：形式发票且销方为空（含「空」等占位）→「无销方（形式发票）」；其余原样，空值 -- */
export function sellerText(L, row) {
  if (!row || typeof row !== 'object') return EMPTY(L);
  const k = SELLER_KEYS.find(x => x in row);
  const v = k ? row[k] : null;
  if (isFormalInvoice(L, row) && isEmptySeller(L, v)) return ui(L).formalNoSellerLabel || EMPTY(L);
  return v === null || v === undefined || v === '' ? EMPTY(L) : String(v);
}
/** 行（或明细行数组）里的销方字段替换成 sellerText 的显示值（只改显示副本，不改原数据） */
export function withSellerText(L, row) {
  if (Array.isArray(row)) return row.map(r => withSellerText(L, r));
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const k of SELLER_KEYS) if (k in out && isFormalInvoice(L, out) && isEmptySeller(L, out[k])) out[k] = ui(L).formalNoSellerLabel || out[k];
  return out;
}

function parseJsonText(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!(/^[{[]/.test(s) && /[}\]]$/.test(s))) return null;
  try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null; } catch (e) { return null; }
}

/** 单个字段值 → 字段表单元格 { kind:'money'|'code'|'text'|'empty', cents?, text, title? } */
export function kvCell(L, key, v, ctx = {}) {
  if (SELLER_KEYS.includes(key) && ctx.parent && isFormalInvoice(L, ctx.parent) && isEmptySeller(L, v)) return { kind: 'text', text: ui(L).formalNoSellerLabel || EMPTY(L), title: v ? `原值：${v}` : null };
  if (MONEY_KEY.test(String(key)) && (v === null || v === undefined || typeof v === 'number' || /^-?\d+$/.test(String(v)))) return { kind: 'money', cents: v === null || v === undefined || v === '' ? null : Number(v), text: '' };
  if (v === null || v === undefined || v === '') return { kind: 'empty', text: EMPTY(L) };
  const c = codeLabel(L, key, v);
  if (c) return { kind: 'code', text: c.text, title: c.title, raw: c.raw, tone: c.tone };
  if (typeof v === 'boolean') return { kind: 'text', text: v ? '是' : '否' };
  if (typeof v === 'object') return { kind: 'text', text: objectText(L, v) };
  return { kind: 'text', text: String(displayText(L, v)) };
}

const isPlainObj = v => v && typeof v === 'object' && !Array.isArray(v);
/**
 * 对象 → 分组字段表模型
 * @returns {{ rows: Array<{k,name,cell}>, groups: Array<{k,title,level,rows?,table?:{cols:Array<{k,name}>,rows:Array<Array<cell>>,total:number}}> }}
 *   rows：顶层标量字段；groups：嵌套对象（各成一组，标题为字段中文名）/ 对象数组（小表）/ JSON 文本字段。
 */
export function kvModel(L, data, opt = {}) {
  const exclude = new Set(opt.exclude || []); const names = opt.names || {}; const maxDepth = opt.maxDepth ?? 2; const maxRows = opt.maxRows ?? 50;
  const nameOf = k => names[k] || fieldName(L, k);
  const groups = [];
  const build = (obj, level, prefix) => {
    const rows = [];
    for (const [k, v0] of Object.entries(obj || {})) {
      if (k.startsWith('_') || (level === 0 && exclude.has(k))) continue;
      const v = parseJsonText(v0) || v0;
      const title = prefix ? `${prefix} · ${nameOf(k)}` : nameOf(k);
      if (isPlainObj(v) && !codeKindOf(L, k)) {
        if (level + 1 > maxDepth) { rows.push({ k, name: nameOf(k), cell: { kind: 'text', text: objectText(L, v) } }); continue; }
        const g = { k: prefix ? `${prefix}.${k}` : k, title, level: level + 1, rows: [] };
        groups.push(g);
        g.rows = build(v, level + 1, title);
        if (!g.rows.length && !groups.some(x => x !== g && x.k.startsWith(g.k + '.'))) g.rows = [{ k: '_', name: nameOf(k), cell: { kind: 'empty', text: '无' } }];
        continue;
      }
      if (Array.isArray(v)) {
        if (!v.length) { rows.push({ k, name: nameOf(k), cell: { kind: 'empty', text: '无' } }); continue; }
        if (v.every(x => x === null || typeof x !== 'object')) { rows.push({ k, name: nameOf(k), cell: { kind: 'text', text: v.map(x => { const c = kvCell(L, k, x); return c.kind === 'money' ? String(x) : c.text; }).join('、') } }); continue; }
        const objs = v.filter(isPlainObj);
        const keys = []; for (const o of objs) for (const kk of Object.keys(o)) if (!kk.startsWith('_') && !keys.includes(kk) && (o[kk] === null || typeof o[kk] !== 'object')) keys.push(kk);
        groups.push({ k: prefix ? `${prefix}.${k}` : k, title, level: level + 1, count: v.length,
          table: { cols: keys.map(kk => ({ k: kk, name: nameOf(kk), money: MONEY_KEY.test(kk) })), rows: objs.slice(0, maxRows).map(o => keys.map(kk => kvCell(L, kk, o[kk], { parent: o }))), total: v.length } });
        continue;
      }
      rows.push({ k, name: nameOf(k), cell: kvCell(L, k, v, { parent: obj }) });
    }
    return rows;
  };
  const top = Array.isArray(data) ? Object.fromEntries(data.map((v, i) => [String(i + 1), v])) : (data || {});
  const rows = build(top, 0, '');
  return { rows, groups };
}
