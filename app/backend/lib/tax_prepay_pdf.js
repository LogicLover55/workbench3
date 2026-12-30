'use strict';
/**
 * 完税证明（电子税务局 PDF）解析 · 2026-12-09 税金板块
 *
 * 为什么自己写：3.0 零依赖（node 内置模块 + node:sqlite），不能引 pdf 库；而电子税务局的
 * 《税收完税证明》是**文本型 PDF**（CID/Identity-H 字体 + ToUnicode CMap），文本直接可读，
 * 不需要任何 OCR —— 拿 ContentStream 顺序输出的文本与人工阅读顺序一致（实测 7 份松岭样例）。
 *
 * 实测文本形如（顺序输出，见 tools/pdf_text_probe.js）：
 *   ...填发日期： 2026年9月30日 税务机关：国家税务总局松岭县税务局
 *   纳税人识别号ID0045纳税人名称示例建工集团有限公司
 *   原 凭 证 号税    种品 目 名 称税款所属时期入(退)库日期 实缴(退)金额
 *   ID0043企业所得税应纳税所得额2026-09-01至2026-09-302026-09-302,825.44
 *   金额合计（大写）人民币贰仟捌佰贰拾伍元肆角肆分¥2825.44
 *   备注: 项目部预缴 正税 主管税务所（科、分局）：...
 *
 * 解析不出关键字段（税种/金额/所属期）时**不猜**：抛 PARSE_FAILED 并把原文尾部带回去，
 * 由界面上人工补录；绝不默认按合计金额入账。
 */

const zlib = require('node:zlib');

// ---------------------------------------------------------------- PDF 文本提取

/** 按 latin1 拆 obj 块（PDF 语法层只关心 ASCII 标记） */
function splitObjects(latin1) {
  const objs = new Map();
  const re = /(\d+)\s+0\s+obj([\s\S]*?)endobj/g;
  let m;
  while ((m = re.exec(latin1))) objs.set(Number(m[1]), m[2]);
  return objs;
}

function inflateObj(objs, id) {
  const body = objs.get(id);
  if (!body) return null;
  const i = body.indexOf('stream');
  if (i < 0) return null;
  let start = i + 6;
  if (body[start] === '\r') start++;
  if (body[start] === '\n') start++;
  const end = body.indexOf('endstream', start);
  if (end < 0) return null;
  const raw = Buffer.from(body.slice(start, end), 'latin1');
  try { return zlib.inflateSync(raw); } catch (e) { /* 非压缩流 */ }
  try { return zlib.inflateRawSync(raw); } catch (e) { /* 放弃 */ }
  return null;
}

/** ToUnicode CMap → {cid: 字符} */
function parseCMap(txt) {
  const map = {};
  const hex2u = h => {
    const hh = h.length <= 4 ? h : h;
    // 多字节 UTF-16BE（如 <D83DDE00>）按 4 位一组拼
    let out = '';
    for (let i = 0; i + 4 <= hh.length; i += 4) {
      const cp = parseInt(hh.slice(i, i + 4), 16);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 8 <= hh.length) {
        const lo = parseInt(hh.slice(i + 4, i + 8), 16);
        out += String.fromCodePoint(((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000);
        i += 4;
      } else out += String.fromCharCode(cp);
    }
    return out;
  };
  for (const blk of txt.match(/beginbfchar([\s\S]*?)endbfchar/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let x;
    while ((x = re.exec(blk))) map[parseInt(x[1], 16)] = hex2u(x[2]);
  }
  for (const blk of txt.match(/beginbfrange([\s\S]*?)endbfrange/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let x;
    while ((x = re.exec(blk))) {
      const a = parseInt(x[1], 16), b = parseInt(x[2], 16), c = parseInt(x[3], 16);
      for (let i = 0; a + i <= b && i < 0x4000; i++) map[a + i] = String.fromCodePoint(c + i);
    }
  }
  return map;
}

/** 字体资源名(/FAAAAI) → BaseFont → ToUnicode 映射 */
function buildFontMaps(objs) {
  const byBase = new Map();
  const byObj = new Map();
  for (const [id, body] of objs) {
    const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
    if (!tu) continue;
    const st = inflateObj(objs, Number(tu[1]));
    if (!st) continue;
    const map = parseCMap(st.toString('latin1'));
    const bf = /\/BaseFont\s*\/([^\s/>]+)/.exec(body);
    if (bf) byBase.set(bf[1], map);
    byObj.set(id, map);
  }
  const nameToBase = new Map();
  for (const [, body] of objs) {
    const re = /\/(F[0-9A-Za-z]+)\s+(\d+)\s+0\s+R/g;
    let x;
    while ((x = re.exec(body))) {
      const fbody = objs.get(Number(x[2])) || '';
      const bf = /\/BaseFont\s*\/([^\s/>]+)/.exec(fbody);
      if (bf) nameToBase.set(x[1], bf[1]);
    }
  }
  return { byBase, byObj, nameToBase };
}

function decodeHex(hex, map) {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    const cid = parseInt(hex.slice(i, i + 4), 16);
    if (map && map[cid] != null) out += map[cid];
  }
  return out;
}

/**
 * 提取全部页面文本（按内容流出现顺序拼接，不做坐标重排）。
 * 电子税务局导出的表格文本顺序与阅读顺序一致；按坐标重排反而会把同一表格行的列拆散。
 */
function extractText(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('extractText 需要 Buffer');
  const latin1 = buf.toString('latin1');
  if (latin1.slice(0, 5) !== '%PDF-') throw new Error('不是 PDF 文件（缺少 %PDF- 头）');
  const objs = splitObjects(latin1);
  const fonts = buildFontMaps(objs);
  const parts = [];
  for (const [, body] of objs) {
    if (!/\/Type\s*\/Page\b/.test(body)) continue;
    const c = /\/Contents\s+(\d+)\s+0\s+R/.exec(body);
    if (!c) continue;
    const st = inflateObj(objs, Number(c[1]));
    if (!st) continue;
    const content = st.toString('latin1');
    let cur = null;
    const tokenRe = /\/F[0-9A-Za-z]+\s+[\d.]+\s+Tf|\[[^\]]*\]\s*TJ|\((?:[^()\\]|\\.)*\)\s*Tj|<([0-9A-Fa-f]+)>\s*Tj/g;
    let t;
    while ((t = tokenRe.exec(content))) {
      const s = t[0];
      let m;
      if ((m = /^\/(F[0-9A-Za-z]+)/.exec(s))) { cur = m[1]; continue; }
      const map = fonts.byBase.get(fonts.nameToBase.get(cur)) || null;
      if ((m = /^<([0-9A-Fa-f]+)>\s*Tj/.exec(s))) { parts.push(decodeHex(m[1], map)); continue; }
      if ((m = /^\[([\s\S]*)\]\s*TJ/.exec(s))) {
        for (const p of m[1].match(/<([0-9A-Fa-f]+)>|\((?:[^()\\]|\\.)*\)/g) || []) {
          parts.push(p[0] === '<' ? decodeHex(p.slice(1, -1), map) : p.slice(1, -1).replace(/\\(.)/g, '$1'));
        }
        continue;
      }
      if ((m = /^\(((?:[^()\\]|\\.)*)\)\s*Tj/.exec(s))) parts.push(m[1].replace(/\\(.)/g, '$1'));
    }
  }
  return parts.join('').replace(/\u00a0/g, ' ');
}

// ---------------------------------------------------------------- 完税证明字段解析

const money = s => Math.round(Number(String(s).replace(/[,，\s]/g, '')) * 100);

/** 税种全名清单（匹配用；顺序影响不大，按长度倒序取最长匹配） */
const TAX_NAMES = [
  '城市维护建设税', '地方教育附加', '教育费附加', '增值税', '企业所得税', '个人所得税',
  '印花税', '房产税', '城镇土地使用税', '土地增值税', '环境保护税', '消费税', '资源税',
  '车船税', '契税', '耕地占用税', '车辆购置税', '水利建设基金', '残疾人就业保障金',
];

function splitTaxAndItem(seg) {
  const hit = TAX_NAMES.filter(n => seg.startsWith(n)).sort((a, b) => b.length - a.length)[0];
  if (!hit) return { taxName: seg.slice(0, 6) || null, itemName: seg.slice(6) || null, unknownTax: true };
  return { taxName: hit, itemName: seg.slice(hit.length) || null, unknownTax: false };
}

/**
 * 解析完税证明文本。
 * @returns {{header:object, rows:object[], totalCents:number, warnings:string[]}}
 */
function parseCert(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const warnings = [];
  const pick = (re, i = 1) => { const m = re.exec(t); return m ? m[i] : null; };

  const certNo = pick(/No[^\d]{0,3}(\d{10,25})/);
  const issue = pick(/填发日期[:：]?\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const issueDate = (() => {
    const m = /填发日期[:：]?\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(t);
    return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : null;
  })();
  const authority = pick(/税务机关[:：]?\s*([^\s纳]{2,30}?(?:税务局|分局|税务所))/);
  const taxpayerId = pick(/纳税人识别号\s*([0-9A-Z]{15,20})/);
  const taxpayerName = pick(/纳税人名称\s*([^\s原]{2,40}?(?=原\s*凭|凭\s*证|$))/);

  // 数据区：从表头「原凭证号…实缴(退)金额」之后 到 「金额合计」之前
  const headIdx = t.search(/原\s*凭\s*证\s*号/);
  const totalIdx = t.search(/金额合计|金额合计（大写）/);
  if (headIdx < 0) throw Object.assign(new Error('未找到「原凭证号」表头，可能不是完税证明 PDF'), { code: 'PARSE_FAILED' });
  const zone = t.slice(headIdx, totalIdx > headIdx ? totalIdx : t.length);

  const rowRe = /(\d{15,25})\s*([\s\S]{2,40}?)\s*(\d{4}-\d{2}-\d{2}\s*至\s*\d{4}-\d{2}-\d{2})\s*(\d{4}-\d{2}-\d{2})\s*([\d,]+\.\d{2})/g;
  const rows = [];
  let m;
  while ((m = rowRe.exec(zone))) {
    const seg = m[2].replace(/\s+/g, '');
    if (/品\s*目\s*名\s*称|税\s*种/.test(seg)) continue;
    const { taxName, itemName, unknownTax } = splitTaxAndItem(seg);
    const [from, to] = m[3].split(/\s*至\s*/);
    rows.push({
      voucherNo: m[1], taxName, itemName,
      periodFrom: from, periodTo: to, payDate: m[4],
      amountCents: money(m[5]),
      unknownTax: !!unknownTax,
    });
    if (unknownTax) warnings.push(`税种「${seg.slice(0, 6)}」不在已知清单，需人工指定科目`);
  }
  if (!rows.length) throw Object.assign(new Error('未解析出税种明细行（表格结构可能变化）'), { code: 'PARSE_FAILED' });

  const totalCents = (() => {
    const m2 = /¥\s*([\d,]+\.\d{2})/.exec(t);
    return m2 ? money(m2[1]) : rows.reduce((s, r) => s + r.amountCents, 0);
  })();
  const sum = rows.reduce((s, r) => s + r.amountCents, 0);
  if (totalCents !== sum) warnings.push(`票面合计 ${(totalCents / 100).toFixed(2)} 与明细合计 ${(sum / 100).toFixed(2)} 不一致，请核对`);

  const remark = pick(/备注[:：]\s*([^主]{0,40})/);
  const periodFrom = rows.map(r => r.periodFrom).sort()[0] || null;
  const periodTo = rows.map(r => r.periodTo).sort().pop() || null;
  const payDate = rows.map(r => r.payDate).sort().pop() || null;

  return {
    header: {
      certNo, voucherNo: rows[0].voucherNo, issueDate, authority,
      taxpayerId, taxpayerName: taxpayerName ? taxpayerName.trim() : null,
      periodFrom, periodTo, payDate,
      period: periodFrom ? periodFrom.slice(0, 7) : null,
      remark: remark ? remark.trim() : null,
    },
    rows, totalCents, warnings,
    rawTextTail: t.slice(Math.max(0, t.length - 400)),
  };
}

/** 一次性：Buffer → 结构 */
function parsePdf(buf) {
  const text = extractText(buf);
  const parsed = parseCert(text);
  return { ...parsed, text };
}

module.exports = { extractText, parseCert, parsePdf, TAX_NAMES, splitTaxAndItem };
