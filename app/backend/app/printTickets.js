'use strict';
/**
 * 审批视图打印票据（2026-12-25 新建）
 *
 * 为什么需要：用户点击「打印」要直接弹出浏览器打印对话框确认，而不是下载 PDF 文件。
 *   浏览器打印对话框只能由打开 PDF 的窗口自己调起；前端先让弹窗打开 PDF 查看器，再调它的 print()。
 *   而 PDF 查看器必须通过同源 http 地址加载（blob: 顶层文档会继承工作台页 CSP、在 PDF 查看器里打不开），
 *   但工作台所有 /api 接口都要求请求头 x-wb3-token，浏览器地址栏/PDF 查看器带不了请求头。
 *   所以：生成 PDF 后由后端放一份到进程内存，换一个随机一次性票据地址 /print-file/<32位十六进制>，
 *   弹窗跳到该地址即用浏览器原生 PDF 查看器打开（矢量、可按原纸张打印），票据 120 秒过期、最多保留 50 份。
 *
 * 安全：票据 16 字节随机、仅本机回环可访问（p4.handle 已限 Host=127.0.0.1/localhost）、不落盘。
 */
const crypto = require('node:crypto');

const TTL_MS = 120000;
const MAX = 50;
const map = new Map();

function sweep() {
  const now = Date.now();
  for (const [k, v] of map) if (v.expiresAt <= now) map.delete(k);
}

function put(buffer, fileName) {
  sweep();
  if (map.size >= MAX) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  const ticket = crypto.randomBytes(16).toString('hex');
  map.set(ticket, { buffer, fileName: String(fileName || 'print.pdf'), expiresAt: Date.now() + TTL_MS });
  return ticket;
}

function get(ticket) {
  const k = String(ticket || '');
  const v = map.get(k);
  if (!v) return null;
  if (v.expiresAt <= Date.now()) { map.delete(k); return null; }
  return v;
}

function size() { sweep(); return map.size; }
function clear() { map.clear(); }

module.exports = { put, get, size, clear, TTL_MS };
