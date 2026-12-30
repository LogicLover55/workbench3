// 命令面板（Ctrl+K）：跳转模块、切换项目、切换密度；↑↓ 选择，Enter 执行，Esc 关闭
import { ref, computed, watch, nextTick } from '../vue.js';
import { app, setBook, setDensity } from '../stores/app.js';
import { ROUTES, openTab, closeTab, closeOthers, closeAll, tabs } from '../router.js';

export default {
  name: 'CommandPalette',
  setup() {
    const q = ref('');
    const idx = ref(0);
    const input = ref(null);
    const cmds = computed(() => [
      ...ROUTES.map(r => ({ id: 'go:' + r.key, label: (tabs.tabs.some(t => t.key === r.key) ? '切换到 · ' : '打开 · ') + r.label, run: () => openTab(r.key) })),
      { id: 'tab:close', label: '页签 · 关闭当前（Alt+W）', run: () => closeTab(tabs.active) },
      { id: 'tab:others', label: '页签 · 关闭其他', run: () => closeOthers(tabs.active) },
      { id: 'tab:all', label: '页签 · 关闭全部', run: () => closeAll() },
      ...app.projects.map(p => ({ id: 'book:' + p.key, label: '切换项目 · ' + p.label, run: () => setBook(p.key) })),
      { id: 'density:compact', label: '密度 · 紧凑', run: () => setDensity('compact') },
      { id: 'density:comfortable', label: '密度 · 舒适', run: () => setDensity('comfortable') },
    ]);
    const list = computed(() => {
      const k = q.value.trim().toLowerCase();
      return (k ? cmds.value.filter(c => c.label.toLowerCase().includes(k) || c.id.includes(k)) : cmds.value).slice(0, 12);
    });
    watch(() => app.palette, v => { if (v) { q.value = ''; idx.value = 0; nextTick(() => input.value && input.value.focus()); } });
    watch(q, () => { idx.value = 0; });
    const close = () => { app.palette = false; };
    const exec = c => { if (!c) return; close(); c.run(); };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); idx.value = Math.min(idx.value + 1, list.value.length - 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); idx.value = Math.max(idx.value - 1, 0); }
      else if (e.key === 'Enter') { e.preventDefault(); exec(list.value[idx.value]); }
    };
    return { app, q, idx, input, list, close, exec, onKey };
  },
  template: `<div v-if="app.palette" class="wb-palette" role="dialog" aria-modal="true" aria-label="命令面板" @click.self="close">
    <div class="wb-palette__box">
      <input ref="input" v-model="q" class="wb-palette__input" type="text" placeholder="输入模块、项目或命令…" aria-label="命令" @keydown="onKey">
      <ul class="wb-palette__list" role="listbox">
        <li v-for="(c, i) in list" :key="c.id" role="option" :aria-selected="i === idx ? 'true' : 'false'" class="wb-palette__item" @mouseenter="idx = i" @click="exec(c)">{{ c.label }}</li>
        <li v-if="!list.length" class="wb-palette__empty">没有匹配的命令</li>
      </ul>
    </div>
  </div>`,
};
