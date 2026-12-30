// 通知归集中心（2026-12-21）——顶栏「通知」按钮 + 右下角面板（类似系统通知中心）
// 所有右下角 toast 都会记入 app.notices（本地持久化，刷新后仍可回查）；未读角标，点卡片标已读，可全部已读/清空。
// 2026-12-22：通知内容必须能复制（用户要把报错原文发给开发/同事排查）：
//   ① 卡片从 <button> 改 <div role="button">——按钮内文字默认不可选中，整条通知选不了；
//   ② 文本区 user-select:text；拖选文字后松手不触发「标已读」（有选区时 onCard 不动）；
//   ③ 每条加「复制」按钮（时间 + 内容），头部加「复制全部」；剪贴板不可用时退回 textarea + execCommand。
import { ref, computed, onMounted, onBeforeUnmount } from '../vue.js';
import { app, toast, markNoticeRead, markAllNoticesRead, clearNotices } from '../stores/app.js';

/** 一条通知的可复制文本：[MM-DD HH:mm] 内容 */
function noticeLine(n) {
  const t = String((n && n.at) || '').replace('T', ' ').slice(5, 16);
  return (t ? `[${t}] ` : '') + String((n && n.text) || '');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch (e) { /* 落到 execCommand 兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}

export default {
  name: 'NotificationCenter',
  setup() {
    const open = ref(false);
    const unread = computed(() => app.notices.filter(n => !n.read).length);
    function toggle() { open.value = !open.value; }
    function close() { open.value = false; }
    function onKey(e) { if (e.key === 'Escape' && open.value) close(); }
    onMounted(() => window.addEventListener('keydown', onKey));
    onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
    /** 点卡片标已读；但用户正在拖选文字时不动，避免复制时把未读标掉/打断选择 */
    function markIfNoSelection(n) {
      const sel = window.getSelection ? String(window.getSelection()) : '';
      if (sel && sel.trim()) return;
      markNoticeRead(n.id);
    }
    async function copyNotice(n) {
      const ok = await copyText(noticeLine(n));
      if (ok) toast('已复制通知内容', 'ok', 2000);
      else toast('复制失败：浏览器不允许访问剪贴板，请手动选中文字后 Ctrl+C', 'warn', 4000);
    }
    async function copyAll() {
      if (!app.notices.length) return;
      const ok = await copyText(app.notices.map(noticeLine).join('\n'));
      if (ok) toast(`已复制全部 ${app.notices.length} 条通知`, 'ok', 2000);
      else toast('复制失败：浏览器不允许访问剪贴板，请手动选中文字后 Ctrl+C', 'warn', 4000);
    }
    return { app, open, unread, toggle, close, markNoticeRead, markAllNoticesRead, clearNotices, markIfNoSelection, copyNotice, copyAll };
  },
  template: `<div class="wb-nc">
    <button type="button" class="wb-nc__bell" :data-on="open ? '1' : null" :aria-expanded="open ? 'true' : 'false'" aria-label="通知中心" title="通知中心" @click="toggle">
      <span>通知</span>
      <span v-if="unread" class="wb-nc__n">{{ unread > 99 ? '99+' : unread }}</span>
    </button>
    <div v-if="open" class="wb-nc__mask" @click.self="close"></div>
    <aside v-if="open" class="wb-nc__panel" aria-label="通知中心">
      <header class="wb-nc__head">
        <b class="wb-nc__title">通知中心</b>
        <span class="wb-nc__sub">{{ app.notices.length }} 条 · 未读 {{ unread }}</span>
        <button type="button" class="wb-nc__act" :disabled="!app.notices.length" title="复制全部通知（时间 + 内容）" @click="copyAll">复制全部</button>
        <button type="button" class="wb-nc__act" :disabled="!unread" @click="markAllNoticesRead">全部已读</button>
        <button type="button" class="wb-nc__act" :disabled="!app.notices.length" @click="clearNotices">清空</button>
        <button type="button" class="wb-nc__x" aria-label="关闭通知中心" title="关闭" @click="close">×</button>
      </header>
      <div v-if="!app.notices.length" class="wb-nc__empty">暂无通知</div>
      <ul v-else class="wb-nc__list">
        <li v-for="n in app.notices" :key="n.id" class="wb-nc__item" :data-tone="n.tone" :data-read="n.read ? '1' : null">
          <div class="wb-nc__card" role="button" tabindex="0" :aria-label="n.read ? '已读通知' : '未读通知，点击标为已读'" @click="markIfNoSelection(n)" @keydown.enter.prevent="markNoticeRead(n.id)" @keydown.space.prevent="markNoticeRead(n.id)">
            <span class="wb-nc__row">
              <span v-if="!n.read" class="wb-nc__dot" aria-hidden="true"></span>
              <span class="wb-nc__time">{{ String(n.at || '').slice(5, 16) }}</span>
              <button type="button" class="wb-nc__copy" title="复制这条通知（时间 + 内容）" @click.stop="copyNotice(n)">复制</button>
            </span>
            <span class="wb-nc__text">{{ n.text }}</span>
          </div>
        </li>
      </ul>
    </aside>
  </div>`,
};
