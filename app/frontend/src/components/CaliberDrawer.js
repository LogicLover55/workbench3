// 口径抽屉（2026-12-20 阶段 5）—— 就地「?」：按编号取单条口径，展示范围 / 口径 / 例子 / 来源，可一键复制
import { ref, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import DetailDrawer from './DetailDrawer.js';

export default {
  name: 'CaliberDrawer',
  components: { DetailDrawer },
  props: {
    open: { type: Boolean, default: false },
    id: { type: String, default: '' },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const entry = ref(null);
    const loading = ref(false);
    const err = ref('');
    const copied = ref(false);
    let copyTimer = null;

    async function load() {
      copied.value = false;
      if (!props.open || !props.id) return;
      loading.value = true; err.value = ''; entry.value = null;
      try {
        const d = await api.meta.caliber(props.id);
        entry.value = (d && d.item) || null;
      } catch (e) { err.value = (e && e.message) || '加载失败'; }
      finally { loading.value = false; }
    }
    watch(() => [props.open, props.id], load, { immediate: true });

    function textOf(c) {
      const out = [c.id + ' ' + c.name, '口径：' + (c.rule || '')];
      if (c.target) out.push('目标口径：' + c.target);
      if (c.sample) out.push('例子：' + (c.sample.input || '') + ' → ' + (c.sample.expect || ''));
      if (c.source) out.push('来源：' + c.source);
      return out.join('\n');
    }
    function fallbackCopy(text) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'wb-cal__copyarea';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) { /* 复制失败不影响查看 */ }
      ta.remove();
    }
    async function copy() {
      const c = entry.value;
      if (!c) return;
      const text = textOf(c);
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
        else fallbackCopy(text);
      } catch (e) { fallbackCopy(text); }
      copied.value = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copied.value = false; }, 1600);
    }

    return { entry, loading, err, copied, copy, close: () => emit('close') };
  },
  template: `<DetailDrawer :open="open" :title="entry ? entry.id + ' · ' + entry.name : '口径说明'" :meta="entry && entry.scope ? [entry.scope] : []" :loading="loading" :error="err" @close="close">
    <template v-if="entry">
      <div class="wb-cal__block">
        <h4>口径</h4>
        <p>{{ entry.rule }}</p>
      </div>
      <div v-if="entry.target" class="wb-cal__block">
        <h4>目标口径</h4>
        <p>{{ entry.target }}</p>
      </div>
      <div v-if="entry.sample" class="wb-cal__block">
        <h4>例子</h4>
        <p>{{ entry.sample.input }} <i class="wb-cal__arrow">→</i> {{ entry.sample.expect }}</p>
      </div>
      <div v-if="entry.source" class="wb-cal__block">
        <h4>来源</h4>
        <p class="wb-cal__src">{{ entry.source }}</p>
      </div>
    </template>
    <template #actions>
      <button type="button" class="wb-btn" :disabled="!entry" @click="copy">{{ copied ? '已复制' : '复制口径' }}</button>
      <button type="button" class="wb-btn" @click="close">关闭</button>
    </template>
  </DetailDrawer>`,
};
