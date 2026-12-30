// 审批视图打印弹窗（2026-12-25 新建）
// 由 OA 单据列表「打印」按钮打开：先显示生成进度 → 向工作台换一次性票据地址 → 自己跳到该地址用浏览器原生 PDF 查看器
// 打开审批视图（241×139.7mm 横向，借款/转账/收工程款/付款自动缩放 1 页，开票明细 ≤5 行 1 页、>5 行多页），
// 随后由打开者（工作台页面）检测就绪并调起打印对话框。生成失败留在本页显示原因，可点「重新生成」。
import { createPrintViewTicket } from './api/endpoints.js';

const params = new URLSearchParams(window.location.search);
const oaId = Number(params.get('id') || 0);
const docNo = params.get('no') || '';
const kind = params.get('kind') || '';
const el = {
  spinner: document.getElementById('pvSpinner'),
  title: document.getElementById('pvTitle'),
  hint: document.getElementById('pvHint'),
  err: document.getElementById('pvErr'),
  retry: document.getElementById('pvRetry'),
};

function notify(data) {
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(Object.assign({ type: 'wb-print', oaId, kind }, data), window.location.origin);
    }
  } catch (e) { /* 打开者已关闭时忽略 */ }
}

function setBusy() {
  el.spinner.hidden = false;
  el.err.hidden = true;
  el.err.textContent = '';
  el.retry.hidden = true;
  el.title.textContent = '正在生成打印视图';
  el.hint.textContent = docNo
    ? `单据 ${docNo} 正在生成审批视图，请稍候，完成后会自动弹出打印对话框…`
    : '正在生成审批视图，请稍候，完成后会自动弹出打印对话框…';
}

function showError(msg) {
  el.spinner.hidden = true;
  el.title.textContent = '生成打印视图失败';
  el.hint.textContent = '可以点下方按钮重试；若仍失败，请关闭本窗口后回到工作台重新点击打印。';
  el.err.textContent = msg;
  el.err.hidden = false;
  el.retry.hidden = false;
}

async function start() {
  if (!Number.isInteger(oaId) || oaId <= 0) {
    showError('缺少单据主键，无法打印审批视图');
    notify({ stage: 'error', message: '缺少单据主键，无法打印审批视图' });
    return;
  }
  setBusy();
  try {
    const t = await createPrintViewTicket(oaId, kind);
    el.hint.textContent = '审批视图已生成，正在打开打印对话框…';
    notify({ stage: 'navigating', url: t.url, fileName: t.fileName });
    window.location.replace(t.url);
  } catch (e) {
    const msg = (e && e.message) || '生成打印视图失败';
    showError(msg);
    notify({ stage: 'error', message: msg });
  }
}

el.retry.addEventListener('click', () => { start(); });
start();
