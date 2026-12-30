// 可搜索下拉（2026-12-11 用户第 1 条）
//
// 起因：3.0「关联单据」原来是原生 <select>，候选有 300 张，只能靠滚动找 —— 用户要的是
//   「直接敲关键字/金额筛出来」。原生 select 不支持输入过滤，所以单独做这个组件，
//   只用于「候选很多、需要搜索」的表单字段（f.searchable === true）。
//
// 两种模式：
//   · 本地过滤：只有 opts，在 label 上做包含匹配（候选已一次性取回，几十条时够用）
//   · 远端搜索：带 remote(kw) => Promise<opts[]>，输入后 debounce 再查接口
//     （候选上限 300，超出部分本地过滤看不到，必须走服务端 q —— linkCandidates 已支持）
//
// 交互：聚焦展开；↑↓ 移动高亮；Enter 选中高亮项；Esc/点外部关闭；选中后输入框显示该项 label。
import { ref, computed, watch, onBeforeUnmount } from '../vue.js';

const norm = v => (v == null ? '' : String(v));

export default {
  name: 'SearchSelect',
  props: {
    modelValue: { type: [String, Number], default: '' },
    opts: { type: Array, default: () => [] },
    placeholder: { type: String, default: '输入关键字搜索' },
    // (kw: string) => opts[]（opts 项形状：{ v, label }）
    remote: { type: Function, default: null },
    emptyText: { type: String, default: '没有匹配的候选' },
    max: { type: Number, default: 300 },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    const root = ref(null);
    const open = ref(false);
    const hi = ref(0);
    const loading = ref(false);
    const err = ref('');
    const list = ref([]);
    const kw = ref('');
    // 选中项的 label 缓存：远端搜索后当前项可能不在新结果里，靠它显示，不让框变空
    let pickedLabel = '';

    function labelOf(v) {
      const id = norm(v);
      if (!id) return '';
      const hit = (props.opts || []).find(o => norm(o.v) === id);
      if (hit) return String(hit.label || '');
      return pickedLabel || '';
    }
    // 「还没开始搜」：输入框内容等于当前选中项 label，或还没选中且输入框为空——此时展示全部候选，
    // 否则一聚焦就被过滤成一两条，看着像候选没了。
    // ⚠️ 不能写成 `!sel || kw===label`：没选中时恒为 true，用户输入了也不会去查（实测踩到）。
    const pristine = () => {
      const sel = norm(props.modelValue);
      if (!sel) return !String(kw.value || '').trim();
      return kw.value === labelOf(sel);
    };

    function localList() {
      const all = props.opts || [];
      const t = String(kw.value || '').trim().toLowerCase();
      if (!t || pristine()) return all;
      return all.filter(o => String(o.label || '').toLowerCase().includes(t) || norm(o.v) === t);
    }

    let token = 0;
    async function refresh() {
      hi.value = 0;
      err.value = '';
      if (!props.remote) { list.value = localList().slice(0, props.max); return; }
      const t = String(kw.value || '').trim();
      if (!t || pristine()) { list.value = (props.opts || []).slice(0, props.max); return; }
      const seq = ++token;
      loading.value = true;
      try {
        const r = await props.remote(t);
        if (seq !== token) return;
        list.value = (Array.isArray(r) ? r : []).slice(0, props.max);
      } catch (e) {
        if (seq !== token) return;
        list.value = [];
        err.value = '搜索失败：' + ((e && e.message) || e);
      } finally {
        if (seq === token) loading.value = false;
      }
    }

    let timer = null;
    function onInput() {
      // 输入即展开：真实用户输入时框是聚焦的，但预填/程序化赋值不一定有 focus 事件，
      // 不在这里补 open 的话搜到结果也不显示（列表 v-if="open"，实测踩到）。
      open.value = true;
      clearTimeout(timer);
      timer = setTimeout(refresh, 320);
    }
    function onFocus() {
      open.value = true;
      refresh();
    }
    function move(d) {
      if (!open.value) { open.value = true; refresh(); return; }
      const n = list.value.length;
      if (!n) return;
      hi.value = (hi.value + d + n) % n;
    }
    function pick(o) {
      if (!o) return;
      pickedLabel = String(o.label || '');
      kw.value = pickedLabel;
      emit('update:modelValue', norm(o.v));
      open.value = false;
    }
    function pickHi() {
      if (!open.value) { onFocus(); return; }
      if (loading.value) return;
      if (list.value[hi.value]) pick(list.value[hi.value]);
      else if (list.value.length === 1) pick(list.value[0]);
    }
    function close() { open.value = false; }
    function onDocDown(e) {
      if (root.value && !root.value.contains(e.target)) close();
    }
    if (typeof document !== 'undefined') document.addEventListener('mousedown', onDocDown, true);
    onBeforeUnmount(() => {
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('mousedown', onDocDown, true);
    });

    // 外部重置（切换动作、预填）时同步显示
    watch(() => props.modelValue, v => {
      const lb = labelOf(v);
      if (lb) kw.value = lb;
      if (open.value) refresh();
    });

    const selectedLabel = computed(() => labelOf(props.modelValue));
    const dirty = computed(() => !!norm(props.modelValue) && kw.value !== selectedLabel.value);

    return { root, open, hi, loading, err, list, kw, onInput, onFocus, move, pick, pickHi, close, selectedLabel, dirty };
  },
  template: `<div class="wb-sselect" ref="root" @keydown.esc.stop="close">
    <input class="wb-confirm__input wb-sselect__input" type="search" v-model="kw" :placeholder="placeholder"
      autocomplete="off" spellcheck="false"
      @focus="onFocus" @input="onInput"
      @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)"
      @keydown.enter.prevent="pickHi" @keydown.tab="close">
    <ul v-if="open" class="wb-sselect__list" role="listbox">
      <li v-if="loading" class="wb-sselect__msg">搜索中…</li>
      <li v-else-if="err" class="wb-sselect__msg wb-sselect__msg--err">{{ err }}</li>
      <li v-else-if="!list.length" class="wb-sselect__msg">{{ emptyText }}</li>
      <template v-else>
        <li v-for="(o, i) in list" :key="o.v" class="wb-sselect__opt" :class="{ 'is-hi': i === hi }"
          role="option" :aria-selected="i === hi" :title="o.label" @mousedown.prevent="pick(o)" @mouseenter="hi = i">
          <span class="wb-sselect__text">{{ o.label }}</span>
        </li>
      </template>
    </ul>
    <p v-if="selectedLabel" class="wb-sselect__sel">已选：<b>{{ selectedLabel }}</b></p>
  </div>`,
};
