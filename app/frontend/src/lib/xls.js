// 导出 Excel（SpreadsheetML 2003 XML，Excel 可直接打开；纯文本拼装 + XML 转义，不依赖外部库）

export function xmlEsc(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

/**
 * @param {string} sheet 工作表名
 * @param {{key:string,label:string,money?:boolean}[]} cols
 * @param {object[]} rows
 */
export function buildXls(sheet, cols, rows) {
  const cell = (c, r) => {
    const v = r[c.key];
    if (c.money && v != null && v !== '' && Number.isFinite(Number(v))) return `<Cell ss:StyleID="m"><Data ss:Type="Number">${(Number(v) / 100).toFixed(2)}</Data></Cell>`;
    if (typeof v === 'number' && Number.isFinite(v)) return `<Cell><Data ss:Type="Number">${v}</Data></Cell>`;
    return `<Cell><Data ss:Type="String">${xmlEsc(Array.isArray(v) ? v.join('、') : v)}</Data></Cell>`;
  };
  const head = `<Row>${cols.map(c => `<Cell ss:StyleID="h"><Data ss:Type="String">${xmlEsc(c.label)}</Data></Cell>`).join('')}</Row>`;
  const body = rows.map(r => `<Row>${cols.map(c => cell(c, r)).join('')}</Row>`).join('');
  return '<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?>'
    + '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">'
    + '<Styles><Style ss:ID="h"><Font ss:Bold="1"/></Style><Style ss:ID="m"><NumberFormat ss:Format="#,##0.00"/></Style></Styles>'
    + `<Worksheet ss:Name="${xmlEsc(String(sheet).slice(0, 31))}"><Table>${head}${body}</Table></Worksheet></Workbook>`;
}

export function downloadText(filename, text, mime = 'application/vnd.ms-excel') {
  const blob = new Blob(['\ufeff' + text], { type: mime + ';charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 2026-12-03：下载服务端生成的二进制文件（未认证台账 xlsx、票面 PDF 等） */
export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename || 'download'; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
