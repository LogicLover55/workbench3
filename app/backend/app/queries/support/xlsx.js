'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 极简 XLSX 写出器（零依赖，2026-11-04）
 *
 * 为什么不用第三方库：本工程零第三方依赖（Node 22 内置 node:sqlite / node:zlib），
 * 引 xlsx/exceljs 会破坏这一约束；而"导出对账台账"只需要一个工作表 + 几列数字。
 *
 * 实现：xlsx 就是一个 zip，里面若干部 XML。字符串用 inlineStr（省掉 sharedStrings.xml），
 * 数字写 <v>，日期写字符串（避免 1900 序列号的时区/精度坑）。
 *
 * 只支持单表；需要多表请自己拼 sheets 数组。
 */

const zlib = require('node:zlib');

const ENC = 'utf8';

/* ---------------- zip ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ -1) >>> 0;
}

function zip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const name = Buffer.from(f.name, ENC);
    const raw = Buffer.from(f.data, ENC);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0, 6);           // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);          // time
    local.writeUInt16LE(0x21, 12);       // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);             // version made by
    cd.writeUInt16LE(20, 6);             // version needed
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x21, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);             // extra
    cd.writeUInt16LE(0, 32);             // comment
    cd.writeUInt16LE(0, 34);             // disk
    cd.writeUInt16LE(0, 36);             // internal attr
    cd.writeUInt32LE(0, 38);             // external attr
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + body.length;
  }

  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, cdBuf, end]);
}

/* ---------------- xml ---------------- */

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // 去掉 XML 非法控制字符（Excel 会直接报文件损坏）
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function colName(n) {                       // 1 → A
  let s = '';
  let x = n;
  while (x > 0) {
    const r = (x - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

/** 样式索引：0 默认 / 1 标题 / 2 表头 / 3 文本边线 / 4 金额边线 / 5 合计金额 / 6 说明 */
const S = { base: 0, title: 1, head: 2, text: 3, money: 4, totalMoney: 5, note: 6 };

function cellXml(ref, v, style) {
  if (v === null || v === undefined || v === '') return `<c r="${ref}" s="${style}"/>`;
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}" s="${style}"><v>${v}</v></c>`;
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
}

/**
 * @param {object} opt
 * @param {string} opt.sheetName
 * @param {string} opt.title            大标题（合并第一行）
 * @param {string[]} opt.meta           副标题行（左对齐，如 打印时间/批次）
 * @param {{label:string,width:number,align?:string}[]} opt.columns
 * @param {Array<Array<string|number|null>>} opt.rows
 * @param {Array<string|number|null>} [opt.footer] 合计行
 * @param {string[]} [opt.notes]        表尾说明
 * @returns {Buffer}
 */
function build(opt) {
  const cols = opt.columns || [];
  const nCol = cols.length;
  const rows = [];

  let r = 1;
  // 大标题
  rows.push(`<row r="${r}" ht="24" customHeight="1">` +
    cellXml(`A${r}`, opt.title || 'Sheet1', S.title) +
    (nCol > 1 ? '' : '') + '</row>');
  const merges = [];
  if (nCol > 1) merges.push(`A1:${colName(nCol)}1`);
  r++;

  // 副标题（打印时间 / 口径说明），每行占一格 + 合并
  for (const m of (opt.meta || [])) {
    rows.push(`<row r="${r}">` + cellXml(`A${r}`, m, S.note) + '</row>');
    if (nCol > 1) merges.push(`A${r}:${colName(nCol)}${r}`);
    r++;
  }

  // 表头
  rows.push('<row r="' + r + '" ht="22" customHeight="1">' +
    cols.map((c, i) => cellXml(colName(i + 1) + r, c.label, S.head)).join('') + '</row>');
  const headRow = r;
  r++;

  // 数据
  for (const row of (opt.rows || [])) {
    const cells = row.map((v, i) => {
      const style = typeof v === 'number' ? S.money : S.text;
      return cellXml(colName(i + 1) + r, v, style);
    }).join('');
    rows.push(`<row r="${r}">${cells}</row>`);
    r++;
  }
  const lastDataRow = r - 1;

  // 合计
  if (opt.footer) {
    const cells = opt.footer.map((v, i) => cellXml(colName(i + 1) + r, v, typeof v === 'number' ? S.totalMoney : S.head)).join('');
    rows.push(`<row r="${r}">${cells}</row>`);
    r++;
  }

  // 表尾说明
  for (const n of (opt.notes || [])) {
    r++;                                   // 空一行
    rows.push(`<row r="${r}">` + cellXml(`A${r}`, n, S.note) + '</row>');
    if (nCol > 1) merges.push(`A${r}:${colName(nCol)}${r}`);
    r++;
  }

  const colsXml = '<cols>' + cols.map((c, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${c.width || 12}" customWidth="1"/>`).join('') + '</cols>';

  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
    `<dimension ref="A1:${colName(nCol)}${r}"/>` +
    '<sheetViews><sheetView workbookViewId="0" showGridLines="0">' +
    `<pane ySplit="${headRow}" topLeftCell="A${headRow + 1}" activePane="bottomLeft" state="frozen"/>` +
    '</sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="16"/>' +
    colsXml +
    '<sheetData>' + rows.join('') + '</sheetData>' +
    (merges.length ? `<mergeCells count="${merges.length}">` +
      merges.map(m => `<mergeCell ref="${m}"/>`).join('') + '</mergeCells>' : '') +
    '<pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>' +
    '<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    '</worksheet>';

  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>' +
    '<fonts count="4">' +
    '<font><sz val="10"/><name val="宋体"/></font>' +
    '<font><b/><sz val="10"/><name val="宋体"/></font>' +
    '<font><b/><sz val="16"/><name val="宋体"/></font>' +
    '<font><sz val="9"/><color rgb="FF666666"/><name val="宋体"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border>' +
    '<left style="thin"><color rgb="FF808080"/></left>' +
    '<right style="thin"><color rgb="FF808080"/></right>' +
    '<top style="thin"><color rgb="FF808080"/></top>' +
    '<bottom style="thin"><color rgb="FF808080"/></bottom>' +
    '<diagonal/></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="7">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">' +
    '<alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
    '<alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">' +
    '<alignment vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1">' +
    '<alignment horizontal="right" vertical="center"/></xf>' +
    '<xf numFmtId="164" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">' +
    '<alignment horizontal="right" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">' +
    '<alignment vertical="center"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${esc((opt.sheetName || 'Sheet1').slice(0, 28))}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';

  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  return zip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

module.exports = { build, buildLedger, colName, S };

/**
 * 台账专用版式（2026-12-01 用户口径：与对话里定稿的 Excel 完全一致）
 *   · 只有「标题 + 表头 + 数据」，没有副标题、合计行、表尾说明
 *   · 黑色细边框、宋体 11、标题宋体 22 加粗
 *   · 金额 0.00（千分位不要）、对方单位左对齐、其余居中
 * 参数：{ sheetName, title, columns:[{label,width}], rows:[[...]] }
 */
const S_LEDGER = { title: 1, center: 2, left: 3, money: 4 };

function buildLedger(opt) {
  const cols = opt.columns || [];
  const nCol = cols.length;
  const rows = [];
  let r = 1;
  rows.push(`<row r="${r}" ht="42" customHeight="1">` + cellXml(`A${r}`, opt.title || '', S_LEDGER.title) + '</row>');
  const merges = nCol > 1 ? [`A1:${colName(nCol)}1`] : [];
  r++;
  const headRow = r;
  rows.push(`<row r="${r}" ht="26" customHeight="1">` +
    cols.map((c, i) => cellXml(colName(i + 1) + r, c.label, S_LEDGER.center)).join('') + '</row>');
  r++;
  for (const row of (opt.rows || [])) {
    const cells = row.map((v, i) => {
      const isNum = typeof v === 'number' && Number.isFinite(v);
      const isLeft = i === (opt.leftColumn == null ? -1 : opt.leftColumn);
      const style = isNum ? S_LEDGER.money : (isLeft ? S_LEDGER.left : S_LEDGER.center);
      return cellXml(colName(i + 1) + r, v, style);
    }).join('');
    rows.push(`<row r="${r}" ht="22" customHeight="1">${cells}</row>`);
    r++;
  }

  const colsXml = '<cols>' + cols.map((c, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${c.width || 12}" customWidth="1"/>`).join('') + '</cols>';

  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:${colName(nCol)}${r - 1}"/>` +
    '<sheetViews><sheetView workbookViewId="0" showGridLines="0">' +
    `<pane ySplit="${headRow}" topLeftCell="A${headRow + 1}" activePane="bottomLeft" state="frozen"/>` +
    '</sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="16"/>' +
    colsXml +
    '<sheetData>' + rows.join('') + '</sheetData>' +
    (merges.length ? `<mergeCells count="${merges.length}">` +
      merges.map(m => `<mergeCell ref="${m}"/>`).join('') + '</mergeCells>' : '') +
    '<pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>' +
    '<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    '</worksheet>';

  const E = 'FF000000';
  const border = `<border><left style="thin"><color rgb="${E}"/></left>` +
    `<right style="thin"><color rgb="${E}"/></right>` +
    `<top style="thin"><color rgb="${E}"/></top>` +
    `<bottom style="thin"><color rgb="${E}"/></bottom><diagonal/></border>`;
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.00"/></numFmts>' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="宋体"/></font>' +
    '<font><b/><sz val="22"/><name val="宋体"/></font>' +
    '</fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill></fills>' +
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>${border}</borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="5">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">' +
    '<alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">' +
    '<alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">' +
    '<alignment horizontal="left" vertical="center"/></xf>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1">' +
    '<alignment horizontal="right" vertical="center"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${esc((opt.sheetName || 'Sheet1').slice(0, 28))}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';

  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  return zip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}
