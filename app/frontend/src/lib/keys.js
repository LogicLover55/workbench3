// 纯函数：键盘（J/K 切换、Enter 处理、Esc 关闭、/ 搜索）

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
}

/** 键盘事件 → 动作；输入框内只认 Esc；带 Ctrl/Alt/Meta 不拦截 */
export function keyAction(e) {
  if (!e || e.ctrlKey || e.altKey || e.metaKey) return null;
  const typing = isTypingTarget(e.target);
  if (e.key === 'Escape') return 'close';
  if (typing) return null;
  switch (e.key) {
    case 'j': case 'J': return 'next';
    case 'k': case 'K': return 'prev';
    case 'Enter': return 'open';
    case '/': return 'search';
    default: return null;
  }
}

/** J/K 移动：未选中时从第一行开始；到头不循环 */
export function moveIndex(cur, len, action) {
  if (!len) return -1;
  if (cur < 0 || cur >= len) return 0;
  if (action === 'next') return Math.min(cur + 1, len - 1);
  if (action === 'prev') return Math.max(cur - 1, 0);
  return cur;
}

/**
 * 页签快捷键（P4 修订）：Ctrl+W / Ctrl+Tab 是浏览器保留键，网页收不到也拦不住，改用 Alt 组合：
 *   Alt+W 关闭当前页签；Alt+← / Alt+→ 切换上一个 / 下一个；Alt+1…9 跳到第 N 个
 * @returns {null | {action:'close'|'prev'|'next'|'nth', index?:number}}
 */
export function tabShortcut(e) {
  if (!e || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  const k = e.key;
  if (k === 'w' || k === 'W' || e.code === 'KeyW') return { action: 'close' };
  if (k === 'ArrowLeft') return { action: 'prev' };
  if (k === 'ArrowRight') return { action: 'next' };
  if (/^[1-9]$/.test(k)) return { action: 'nth', index: Number(k) - 1 };
  return null;
}
