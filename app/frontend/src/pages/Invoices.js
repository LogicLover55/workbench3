// 发票中心：发票列表（范围外·不处理 / 待补抓销方税号 单独标记）、未认证台账、待验收、入池待传、缺抵扣额、移交批次
//   P4 三次修订（11-26 13:38）：本模块不再有期间选择器（含子视图），数据不按期间过滤，按各视图原有状态 / 筛选显示；
//   形式发票（T0）销方为空显示「无销方（形式发票）」（列表与抽屉）；抽屉按 票面 / 抵扣 / 易税摘要 / 3.0 匹配结果 分组字段表显示。
import { definePage } from './_page.js';
import { api, downloadFile, downloadTickets } from '../api/endpoints.js';
import { findArray, pick } from '../lib/pick.js';
import { col } from './_cols.js';
import { flagsOf, label, app } from '../stores/app.js';
import { facet } from './_facets.js';
import { codeText, sellerText, withSellerText, fieldName } from '../lib/labels.js';
// 2026-12-10：移交批次改成「批次行点开看逐票明细」的独立组件（原来只是一个平表格）
import HandoverBatches from '../components/HandoverBatches.js';

// 新增状态标记 KPI：计数来自服务端维度 flag（全量口径，不是当前页）
const flagKpis = d => Object.keys((app.labels && app.labels.flags) || {}).map(f => ({ key: 'flag:' + f, label: label('flag', f).label, value: Number(facet(d, 'flag')[f]) || 0, tone: label('flag', f).tone, where: { 'f.flag': f } })).filter(k => k.value > 0);
const invCols = [
  { ...col.title('invoice_no', '发票', ['invoice_no', 'invoiceNo'], ['seller_name', 'sellerName']), sub: r => sellerText(app.labels, r) },
  col.date('invoice_date', '开票日期', ['invoice_date', 'invoiceDate']),
  col.badge('invoice_type', '票种', 'invoiceType', ['invoice_type', 'invoiceType']),
  col.money('total_cents', '价税合计', ['total_cents', 'totalCents']), col.money('tax_cents', '税额', ['tax_cents', 'taxCents']),
  col.badge('ys_status', '易税状态', 'yishui', ['ys_status', 'ysStatus']),
  col.text('deduct', '抵扣额', ['deduct.label', 'deduct.note', 'deduct.state']),
  col.flags(),
  col.text('project', '项目', ['project', 'books'], { format: v => (Array.isArray(v) ? v.map(x => codeText(app.labels, x) || x).join('、') : (codeText(app.labels, v) || v || '--')) }),
];
// 抽屉分组：嵌套对象各成一组（两列字段表），对象数组成表格；不再把整段对象拼成一行
const GROUPED = ['deduct', 'deductionCheck', 'yishuiSummary', 'matchV3'];
const LISTED = ['relations', 'yishuiLines', 'vouchers', 'files', 'handovers'];
const ysCols = [
  col.text('inv_no', '票号', ['inv_no']), col.text('keep_no', '留存号', ['keep_no']), col.text('book', '账簿', ['book'], { format: v => codeText(app.labels, v) || v || '--' }),
  col.text('book_period', '记账期间', ['book_period']), col.text('book_no', '记账凭证号', ['book_no']),
  col.money('amount_tax_cents', '价税合计', ['amount_tax_cents']), col.money('tax_cents', '税额', ['tax_cents']), col.money('deduction_cents', '抵扣额', ['deduction_cents']),
  col.badge('operate_status', '易税状态', 'yishui', ['operate_status']), col.badge('inv_type', '票种', 'invoiceType', ['inv_type']),
  col.date('billing_date', '开票日期', ['billing_date']), col.text('seller', '销方', ['seller'], { format: (v, r) => sellerText(app.labels, r) }),
];
const fileCols = [col.text('file_path', '文件', ['file_path'], { max: 60 }), col.text('source', '来源', ['source']), col.text('ocr_status', '识别状态', ['ocr_status']), col.date('created_at', '入库时间', ['created_at'])];
const invDetail = {
  title: r => { const s = sellerText(app.labels, r); return s && s !== '--' ? s : pick(r, 'invoice_no', 'invoiceNo'); }, code: r => pick(r, 'invoice_no', 'invoiceNo'),
  load: r => api.invoices.detail(r.id),
  sections: (r, d) => {
    const x = withSellerText(app.labels, d || r);
    const grp = k => (x && x[k] && typeof x[k] === 'object' ? [{ type: 'kv', title: fieldName(app.labels, k), data: x[k] }] : []);
    return [{ type: 'flags', codes: flagsOf(d || r) }, { type: 'kv', title: '票面', data: x, exclude: [...GROUPED, ...LISTED] },
      ...GROUPED.flatMap(grp),
      ...(d && Array.isArray(d.yishuiLines) ? [{ type: 'table', title: '易税明细', rows: d.yishuiLines, columns: ysCols, id: 'inv.ys' }] : []),
      ...(d && Array.isArray(d.relations) ? [{ type: 'table', title: '关联单据', rows: d.relations, id: 'inv.rel' }] : []),
      ...(d && Array.isArray(d.vouchers) && d.vouchers.length ? [{ type: 'table', title: '关联凭证', rows: d.vouchers, id: 'inv.vou' }] : []),
      ...(d && Array.isArray(d.files) && d.files.length ? [{ type: 'table', title: '票面文件', rows: d.files, columns: fileCols, id: 'inv.files' }] : []),
      ...(d && Array.isArray(d.handovers) && d.handovers.length ? [{ type: 'table', title: '移交记录', rows: d.handovers, id: 'inv.hand' }] : [])];
  },
};

export default definePage({
  name: 'invoices',
  title: '发票中心',
  tabs: [
    {
      key: 'list', label: '发票', paged: true,   // 11-26 13:38：不按期间（原按开票月），全部发票按状态 / 标记筛选
      load: (ctx, pg) => api.v3.list('invoices', ctx, pg),
      kpis: d => [{ key: 'all', label: '发票总数', value: Object.values(facet(d, 'invoiceType')).reduce((s, n) => s + n, 0) }, ...flagKpis(d)],
      columns: invCols, rowKey: 'id', detail: invDetail,
      writes: [{ key: 'invoices.collect', scope: 'row', primary: true }, { key: 'invoices.collect', scope: 'batch' },
        { key: 'invoices.yishuiLookup', scope: 'row' }, { key: 'invoices.buyerTaxFill', scope: 'batch' }],
      // 2026-12-07 P4：打印票面改成下载型页面动作（后端直接下发 PDF 附件）。
      // 原来挂在 writes 上会走 JSON 解析，拿到二进制后前端只能报"已返回结果"，用户其实没拿到文件。
      actions: [{ label: '查看可补全购买方', run: () => api.invoices.buyerTaxPreview().then(r => {
        const n = Number((r && r.total) || 0);
        if (!n) return { text: '没有可补全的购买方税号（缺税号的票都没命中字典）', kind: 'warn' };
        return { text: `可补全 ${n} 张：${(r.groups || []).map(g => `${g.name} → ${g.taxNo} ×${g.count}`).join('；')}；确认后点批量按钮「补全购买方税号」写入`, kind: 'ok' };
      }) }, { label: '打印选中票面', run: (ctx, sel) => {
        const ids = (sel || []).map(r => Number(r && r.id)).filter(n => Number.isInteger(n) && n > 0);
        if (!ids.length) return { text: '先在列表里勾选要打印的发票（一票一页，240×140 毫米）', kind: 'warn' };
        return downloadTickets(ids).then(r => ({ text: `已导出 ${ids.length} 张票面 PDF（约 ${Math.max(1, Math.round(r.bytes / 1024))} 千字节）`, kind: 'ok' }));
      } }],
    },
    {
      key: 'uncertified', label: '未认证台账', paged: true,
      load: (ctx, pg) => api.v3.list('invoices-uncertified', ctx, pg),
      lead: d => ({ label: '未认证进项税额', value: pick(d, 'extra.summary.taxCents'), money: true, tone: 'warn' }),
      kpis: d => [{ key: 'n', label: '张数', value: pick(d, 'extra.summary.count') }, { key: 'h', label: '已移交', value: pick(d, 'extra.summary.handedCount') }],
      columns: [col.text('seq', '序号', ['seq']), col.text('project', '项目', ['project', 'company']), col.text('voucherNo', '凭证号', ['voucherNo']), col.text('invoiceNo', '发票号', ['invoiceNo']),
        col.date('invoiceDate', '开票日期', ['invoiceDate']), col.text('sellerName', '销方', ['sellerName'], { max: 30, format: (v, r) => sellerText(app.labels, r) }), col.money('amountCents', '金额', ['amountCents']), col.money('taxCents', '税额', ['taxCents']), col.money('totalCents', '价税合计', ['totalCents'])],
      rowKey: 'id',
      // 2026-12-07 P4：2.1 的「撤销上交」——勾选票退回未移交（与移交共用同一接口，action:'undo'）
      writes: [{ key: 'invoices.handover', scope: 'page' }, { key: 'invoices.undoHandover', scope: 'batch' }],
      // 2026-12-03 第 2 批：导出未认证台账（GET xlsx，非写动作，走页面动作而不是写按钮）
      actions: [{ label: '导出台账', run: ctx => downloadFile('/api/invoices/uncertified/export', { book: ctx.book }, '未认证台账')
        .then(r => ({ text: `已导出未认证台账（约 ${Math.max(1, Math.round(r.bytes / 1024))} 千字节）`, kind: 'ok' })) },
      // 2026-12-07 P4：2.1 的「导出发票文件」——一票一页 PDF 原件，勾选则只导勾选的，未勾选导当前账簿
      { label: '导出发票文件', run: (ctx, sel) => {
        const ids = (sel || []).map(r => Number(r && r.id)).filter(n => Number.isInteger(n) && n > 0);
        if (!ids.length && !ctx.book) return { text: '先勾选要导出的票，或确认当前账簿已选', kind: 'warn' };
        return downloadTickets(ids, ctx.book)
          .then(r => ({ text: `已导出${ids.length ? ` ${ids.length} 张` : '当前账簿'}票面 PDF（约 ${Math.max(1, Math.round(r.bytes / 1024))} 千字节）`, kind: 'ok' }));
      } }],
    },
    { key: 'accept', label: '待验收', paged: true, load: (ctx, pg) => api.v3.list('invoices-accept', ctx, pg), rowKey: 'id', writes: [{ key: 'invoices.accept', scope: 'batch' }] },
    { key: 'pool', label: '入池待传', paged: true, load: (ctx, pg) => api.v3.list('invoices-pool', ctx, pg), rowKey: 'id', writes: [{ key: 'invoices.poolUpload', scope: 'batch' }] },
    { key: 'deduction', label: '抵扣额待补', paged: true, load: (ctx, pg) => api.v3.list('invoices-deduction', ctx, pg), lead: d => ({ label: '张抵扣额待补', value: d.total || 0, tone: d.total ? 'danger' : 'ok' }), rowKey: 'id' },
    { key: 'handover', label: '移交批次', component: HandoverBatches, load: ctx => api.invoices.handoverBatches(ctx) },
  ],
});
