'use strict';
// 原型：零依赖 PDF 文本提取（CID/Identity-H + ToUnicode CMap），只为看真实完税证明版式
const fs = require('node:fs');
const zlib = require('node:zlib');

const file = process.argv[2];
const buf = fs.readFileSync(file);
const s = buf.toString('latin1');

// 1) 抓所有 obj 的原始块
const objRe = /(\d+)\s+0\s+obj([\s\S]*?)endobj/g;
const objs = new Map();
let m;
while ((m = objRe.exec(s))) objs.set(Number(m[1]), m[2]);

// 2) 解所有 stream（latin1 索引 → 用 buffer 偏移更可靠：这里按 obj 块内定位）
function inflateObj(id) {
  const body = objs.get(id);
  if (!body) return null;
  const i = body.indexOf('stream');
  if (i < 0) return null;
  let start = i + 6;
  if (body[start] === '\r') start++;
  if (body[start] === '\n') start++;
  const end = body.indexOf('endstream', start);
  const raw = Buffer.from(body.slice(start, end), 'latin1');
  try { return zlib.inflateSync(raw); } catch (e) { try { return zlib.inflateRawSync(raw); } catch (e2) { return null; } }
}

// 3) ToUnicode CMap → {cid: char}
function parseCMap(txt) {
  const map = {};
  const hex2u = h => {
    const cp = parseInt(h, 16);
    return cp <= 0xffff ? String.fromCharCode(cp) : String.fromCodePoint(cp);
  };
  for (const blk of txt.match(/beginbfchar([\s\S]*?)endbfchar/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let x; while ((x = re.exec(blk))) map[parseInt(x[1], 16)] = hex2u(x[2]);
  }
  for (const blk of txt.match(/beginbfrange([\s\S]*?)endbfrange/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let x;
    while ((x = re.exec(blk))) {
      const a = parseInt(x[1], 16), b = parseInt(x[2], 16), c = parseInt(x[3], 16);
      for (let i = 0; a + i <= b && i < 0x1000; i++) map[a + i] = String.fromCodePoint(c + i);
    }
  }
  return map;
}

// 4) 字体名 → ToUnicode 映射
const fontMaps = new Map(); // name(/FAAAAI) → map
for (const [id, body] of objs) {
  const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
  const bf = /\/BaseFont\s*\/([^\s\/>]+)/.exec(body);
  if (!tu) continue;
  const st = inflateObj(Number(tu[1]));
  if (!st) continue;
  const map = parseCMap(st.toString('latin1'));
  if (bf) fontMaps.set(bf[1], map);
  fontMaps.set('#' + id, map);
}
// 资源名 → BaseFont 映射（/FAAAAI 20 0 R）
const nameToFont = new Map();
for (const [id, body] of objs) {
  const re = /\/(F[0-9A-Za-z]+)\s+(\d+)\s+0\s+R/g;
  let x;
  while ((x = re.exec(body))) {
    const fbody = objs.get(Number(x[2])) || '';
    const bf = /\/BaseFont\s*\/([^\s\/>]+)/.exec(fbody);
    if (bf) nameToFont.set(x[1], bf[1]);
  }
}

// 5) 解析内容流文本
function decodeHex(hex, map) {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    const cid = parseInt(hex.slice(i, i + 4), 16);
    out += map && map[cid] != null ? map[cid] : `?${cid.toString(16)}`;
  }
  return out;
}

const lines = [];
for (const [id, body] of objs) {
  if (!/\/Type\s*\/Page\b/.test(body)) continue;
  const c = /\/Contents\s+(\d+)\s+0\s+R/.exec(body);
  if (!c) continue;
  const st = inflateObj(Number(c[1]));
  if (!st) continue;
  const content = st.toString('latin1');
  let curFont = null, x = 0, y = 0;
  const tokens = content.match(/\/F[0-9A-Za-z]+\s+[\d.]+\s+Tf|[-0-9.]+\s+[-0-9.]+\s+(?:Td|TD)|[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+Tm|\[[^\]]*\]\s*TJ|\((?:[^()\\]|\\.)*\)\s*Tj|<([0-9A-Fa-f]+)>\s*Tj/g) || [];
  for (const t of tokens) {
    let mm;
    if ((mm = /^\/(F[0-9A-Za-z]+)/.exec(t))) { curFont = mm[1]; continue; }
    if ((mm = /^([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+Tm/.exec(t))) { x = +mm[5]; y = +mm[6]; continue; }
    if ((mm = /^([-0-9.]+)\s+([-0-9.]+)\s+(Td|TD)/.exec(t))) { x += +mm[1]; y += +mm[2]; continue; }
    const fontMap = fontMaps.get(nameToFont.get(curFont) || '') || fontMaps.get('#' + 0);
    let txt = '';
    if ((mm = /^<([0-9A-Fa-f]+)>\s*Tj/.exec(t))) txt = decodeHex(mm[1], fontMap);
    else if ((mm = /^\[([\s\S]*)\]\s*TJ/.exec(t))) {
      const parts = mm[1].match(/<([0-9A-Fa-f]+)>|\((?:[^()\\]|\\.)*\)/g) || [];
      for (const p of parts) {
        if (p[0] === '<') txt += decodeHex(p.slice(1, -1), fontMap);
        else txt += p.slice(1, -1).replace(/\\(.)/g, '$1');
      }
    } else if ((mm = /^\(((?:[^()\\]|\\.)*)\)\s*Tj/.exec(t))) txt = mm[1].replace(/\\(.)/g, '$1');
    if (txt) lines.push({ y: Math.round(y), x: Math.round(x), t: txt });
  }
}
lines.sort((a, b) => a.y - b.y || a.x - b.x);
// 按 y 聚行
const grouped = [];
for (const l of lines) {
  const g = grouped[grouped.length - 1];
  if (g && Math.abs(g.y - l.y) <= 2) { g.items.push(l); }
  else grouped.push({ y: l.y, items: [l] });
}
for (const g of grouped) {
  g.items.sort((a, b) => a.x - b.x);
  const text = g.items.map(i => i.x + ':' + i.t.replace(/\s+/g,'')).join(' | ');
  if (text.trim()) console.log(`y=${g.y}\t${text}`);
}
