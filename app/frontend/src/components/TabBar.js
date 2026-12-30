// 已打开页签条（参考 2.0 workspace「已打开模块」）：点击切换、× 关闭、中键关闭；右键菜单 / ▾ 页签菜单：刷新、关闭、关闭其他、关闭右侧、关闭全部
//   上限 MAX_TABS（超出时自动关闭最久未用的页签并提示）；页签多时横向滚动，并可从 ▾ 菜单直接跳转
//   快捷键（外壳统一处理）：Alt+W 关闭当前；Alt+← / Alt+→ 切换；Alt+1…9 跳到第 N 个
//   2026-12-21：右键菜单加「刷新」——触发增量抓取（只翻 OA 每类列表第 1 页，合并进完整快照），
//     不是「立即同步」那种全量/早停；完成后重拉当前页签数据并刷新侧栏摘要。
import { computed, ref, nextTick, onMounted, onBeforeUnmount, watch } from '../vue.js';
import { tabs, routeOf, openTab, closeTab, closeOthers, closeRight, closeAll, MAX_TABS } from '../router.js';
import { api } from '../api/endpoints.js';
import { toast, notify, writeInfo, refreshSummary, bumpReload, beginTask, endTask, friendlyError } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';

export default {
  name: 'TabBar',
  setup() {
    const list = computed(() => tabs.tabs.map((t, i) => ({ key: t.key, i, label: (routeOf(t.key) || {}).label || t.key, filtered: Object.keys(t.query || {}).some(k => k !== 'tab'), active: t.key === tabs.active })));
    const menu = ref(null);            // { key, x, y, from: 'ctx'|'all' }
    const menuEl = ref(null);
    const strip = ref(null);
    const idx = computed(() => list.value.findIndex(t => t.key === (menu.value && menu.value.key)));
    function place() {
      // 右键菜单按鼠标位置浮出：坐标经 CSSOM 自定义属性写入（不在模板写内联 style），颜色仍只来自主题
      nextTick(() => {
        const m = menu.value; const el = menuEl.value; if (!m || !el) return;
        const w = el.offsetWidth || 180; const h = el.offsetHeight || 160;
        const x = Math.max(4, Math.min(m.x, window.innerWidth - w - 4)); const y = Math.max(4, Math.min(m.y, window.innerHeight - h - 4));
        el.style.setProperty('--wb-menu-x', x + 'px'); el.style.setProperty('--wb-menu-y', y + 'px');
        const first = el.querySelector('button:not([disabled])'); if (first) first.focus();
      });
    }
    function onCtx(e, t) { e.preventDefault(); menu.value = { key: t.key, x: e.clientX, y: e.clientY, from: 'ctx' }; place(); }
    function onAll(e) { const r = e.currentTarget.getBoundingClientRect(); menu.value = { key: tabs.active, x: r.right - 220, y: r.bottom + 4, from: 'all' }; place(); }
    const close = () => { menu.value = null; };
    const run = fn => { const k = menu.value && menu.value.key; close(); fn(k); };
    // 2026-12-21：页签右键「刷新」= 增量抓取 OA 最新完结单（sources:['oa'], incremental:true），
    //   只翻每类列表第 1 页，快、不替代「立即同步」；完事重拉当前页签数据 + 侧栏摘要。
    const refreshing = ref(false);
    async function doRefresh() {
      if (refreshing.value) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用，仅刷新本页数据', 'warn'); return; }
      refreshing.value = true;
      const tid = beginTask({ key: 'tab-refresh', label: '刷新：增量抓取 OA 新完结单' });
      try {
        const r = await api.sync.oaRefresh();
        const oa = (r && r.results && r.results.oa) || {};
        const errs = (r && r.errors) || [];
        const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
        if (errs.length) toast(`刷新未完成：${errs.map(e => e.message || e.label || e.source).join('；').slice(0, 160)}`, 'danger', 8000);
        else notify(`OA 刷新完成：新增 ${n(oa.inserted)} 单 · 更新 ${n(oa.updated)} 单 · 未变 ${n(oa.unchanged)}（共 ${n(oa.fetched)} 张）`, 'ok');
        refreshSummary().catch(() => { /* 取摘要失败不影响刷新结论 */ });
        bumpReload();
      } catch (e) {
        toast(`刷新失败：${friendlyError(e) || '请求未成功'}`, 'danger', 8000);
      } finally {
        endTask(tid);
        refreshing.value = false;
      }
    }
    const onAux = (e, t) => { if (e.button === 1) { e.preventDefault(); closeTab(t.key); } };
    const scrollBy = d => { if (strip.value) strip.value.scrollBy({ left: d * 240, behavior: 'smooth' }); };
    const overflow = ref(false);
    const measure = () => { const s = strip.value; overflow.value = !!(s && s.scrollWidth > s.clientWidth + 2); };
    // 2026-12-03 P0 审计修复：原来只在 tabs.active / tabs.tabs.length 变化时靠 watch+nextTick 跑一次
    // measure()，页签文字异步渲染、字体换入等场景会有短暂滞后（溢出了但箭头还没出现）。改用
    // ResizeObserver 直接盯 strip 实际宽度变化，不依赖 Vue 的更新时机。
    let ro = null;
    watch(() => tabs.active, () => nextTick(() => {
      measure();
      const el = strip.value && strip.value.querySelector('[data-active="1"]');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }));
    watch(() => tabs.tabs.length, () => nextTick(measure));
    const onDoc = e => { if (menu.value && menuEl.value && !menuEl.value.contains(e.target)) close(); };
    const onKey = e => { if (menu.value && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    onMounted(() => {
      document.addEventListener('mousedown', onDoc, true); window.addEventListener('keydown', onKey, true); window.addEventListener('resize', measure); nextTick(measure);
      if (window.ResizeObserver && strip.value) { ro = new ResizeObserver(measure); ro.observe(strip.value); }
    });
    onBeforeUnmount(() => { document.removeEventListener('mousedown', onDoc, true); window.removeEventListener('keydown', onKey, true); window.removeEventListener('resize', measure); if (ro) ro.disconnect(); });
    return { tabs, list, menu, menuEl, strip, idx, onCtx, onAll, close, run, onAux, scrollBy, overflow, openTab, closeTab, closeOthers, closeRight, closeAll, MAX_TABS, refreshing, doRefresh };
  },
  template: `<div class="wb-tabbar" data-slot="tabbar" :data-overflow="overflow ? '1' : null">
    <button v-if="overflow" type="button" class="wb-tabbar__scroll" aria-label="向左滚动页签" @click="scrollBy(-1)">‹</button>
    <div ref="strip" class="wb-tabbar__strip" role="tablist" aria-label="已打开的模块">
      <div v-for="t in list" :key="t.key" class="wb-tabitem" :data-active="t.active ? '1' : null" @contextmenu="onCtx($event, t)" @auxclick="onAux($event, t)" @mousedown.middle.prevent>
        <button type="button" role="tab" class="wb-tabitem__main" :id="'wb-tab-' + t.key" :aria-selected="t.active ? 'true' : 'false'" :aria-controls="'wb-pane-' + t.key"
          :title="t.label + (t.i < 9 ? '（Alt+' + (t.i + 1) + '）' : '')" @click="openTab(t.key)">{{ t.label }}<span v-if="t.filtered" class="wb-tabitem__dot" title="该页签有筛选条件" aria-hidden="true"></span></button>
        <button type="button" class="wb-tabitem__close" :aria-label="'关闭 ' + t.label" :title="'关闭 ' + t.label + (t.active ? '（Alt+W）' : '')" @click="closeTab(t.key)">×</button>
      </div>
    </div>
    <button v-if="overflow" type="button" class="wb-tabbar__scroll" aria-label="向右滚动页签" @click="scrollBy(1)">›</button>
    <span class="wb-tabbar__count" :data-near-limit="list.length >= MAX_TABS - 2 ? '1' : null" :title="'最多同时打开 ' + MAX_TABS + ' 个页签，超出时自动关闭最久未用的'">{{ list.length }}/{{ MAX_TABS }}</span>
    <button type="button" class="wb-tabbar__menu" aria-haspopup="menu" :aria-expanded="menu && menu.from === 'all' ? 'true' : 'false'" title="页签菜单" @click="onAll">▾</button>
    <div v-if="menu" ref="menuEl" class="wb-ctxmenu" role="menu" :aria-label="'页签菜单'">
      <template v-if="menu.from === 'all'">
        <div class="wb-ctxmenu__title">已打开 {{ list.length }} 个页签</div>
        <button v-for="t in list" :key="'go' + t.key" type="button" role="menuitemradio" class="wb-ctxmenu__item" :aria-checked="t.active ? 'true' : 'false'" @click="run(() => openTab(t.key))">{{ t.label }}</button>
        <div class="wb-ctxmenu__sep" role="separator"></div>
      </template>
      <button type="button" role="menuitem" class="wb-ctxmenu__item" :disabled="refreshing" title="增量抓取 OA 最新完结单（不跑全量同步），完成后刷新本页数据" @click="run(doRefresh)">刷新</button>
      <div class="wb-ctxmenu__sep" role="separator"></div>
      <button type="button" role="menuitem" class="wb-ctxmenu__item" :disabled="idx < 0" @click="run(closeTab)">关闭<kbd v-if="menu.key === tabs.active">Alt+W</kbd></button>
      <button type="button" role="menuitem" class="wb-ctxmenu__item" :disabled="list.length < 2" @click="run(closeOthers)">关闭其他</button>
      <button type="button" role="menuitem" class="wb-ctxmenu__item" :disabled="idx < 0 || idx >= list.length - 1" @click="run(closeRight)">关闭右侧</button>
      <button type="button" role="menuitem" class="wb-ctxmenu__item" :disabled="!list.length" @click="run(() => closeAll())">关闭全部</button>
    </div>
  </div>`,
};
