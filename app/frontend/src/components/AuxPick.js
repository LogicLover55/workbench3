// 辅助核算可搜索下拉（2026-12-11 用户第 3 条：客商/人员/班组下拉样式与借/贷一致）
//
// 背景：原来 4 个辅助输入框用的是 input + <datalist>，弹层是**浏览器原生渲染，CSS 完全控制不到**，
//   所以「改样式」怎么改都不生效。改为自绘弹层：输入框沿用分录表 input 样式，
//   候选面板白底 + 1px 边框 + 紧凑行 + 悬停高亮（与原生 select 下拉观感一致）。
//
// 浮层用 position:fixed：分录表在 .wb-vd__scroll（overflow:auto）里，absolute 会被裁成一条缝。
//   草稿弹窗 .wb-dmodal__card 有 transform，fixed 的包含块会变成它 —— 坐标要按那个祖先扣偏移。
//
// 输入即筛（包含匹配，不区分大小写），仍允许填缓存里没有的新名字（现查补档要用）。
import { ref, computed, watch, onBeforeUnmount, nextTick } from '../vue.js';

const norm = v => (v == null ? '' : String(v));

/** 最近的 transform/filter/perspective 祖先：fixed 定位的包含块（没有就是视口） */
function baseOf(el) {
  let n = el && el.parentElement;
  while (n && n !== document.body && n !== document.documentElement) {
    const cs = getComputedStyle(n);
    if (cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none') return n;
    n = n.parentElement;
  }
  return null;
}

export default {
  name: 'AuxPick',
  props: {
    modelValue: { type: [String, Number], default: '' },
    opts: { type: Array, default: () => [] },      // [{ name, code }]
    placeholder: { type: String, default: '' },
    disabled: { type: Boolean, default: false },
    inputClass: { type: String, default: '' },
    max: { type: Number, default: 200 },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    const root = ref(null);
    const open = ref(false);
    const hi = ref(0);
    const kw = ref(norm(props.modelValue));
    const panel = ref(null);      // 浮层元素：位置用 JS 直接赋（模板禁 :style，见 static.test.js）
    let picked = norm(props.modelValue);

    const all = computed(() => (props.opts || []).filter(o => o && o.name));
    // 输入框内容 == 已选项名 或为空时展示全部（刚聚焦不该只剩一两条）
    const pristine = () => {
      const t = kw.value.trim();
      return !t || t === picked;
    };
    const list = computed(() => {
      const t = kw.value.trim().toLowerCase();
      if (pristine()) return all.value.slice(0, props.max);
      return all.value.filter(o => String(o.name).toLowerCase().includes(t)).slice(0, props.max);
    });

    function place() {
      const inp = root.value && root.value.querySelector('input');
      const el = panel.value;
      if (!inp || !el) return;
      const r = inp.getBoundingClientRect();
      const b = baseOf(root.value);
      const br = b ? b.getBoundingClientRect() : { left: 0, top: 0 };
      el.style.left = Math.round(r.left - br.left) + 'px';
      el.style.top = Math.round(r.bottom - br.top + 2) + 'px';
      el.style.width = Math.max(Math.round(r.width), 180) + 'px';
      el.style.opacity = '1';   // CSS 默认 opacity:0，定位好了再显形（避免在左上角闪一下）
    }
    function show() {
      if (props.disabled) return;
      open.value = true; hi.value = 0;
      nextTick(place);
    }
    function close() { open.value = false; }

    function onInput(e) {
      kw.value = e.target.value;
      picked = '';                 // 用户改成新词，不再算"已选"
      emit('update:modelValue', kw.value);
      show();
    }
    function pick(o) {
      if (!o) return;
      picked = String(o.name);
      kw.value = picked;
      emit('update:modelValue', picked);
      close();
    }
    function move(d) {
      if (!open.value) { show(); return; }
      const n = list.value.length;
      if (!n) return;
      hi.value = (hi.value + d + n) % n;
    }
    function choose() {
      if (!open.value) { show(); return; }
      if (list.value[hi.value]) pick(list.value[hi.value]);
      else if (list.value.length === 1) pick(list.value[0]);
    }

    // 滚动/缩放会让 fixed 浮层和输入框错位，直接收起（比追着算坐标稳）
    function onScroll() { if (open.value) close(); }
    function onDocDown(e) { if (root.value && !root.value.contains(e.target)) close(); }
    if (typeof document !== 'undefined') {
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onScroll);
    }
    onBeforeUnmount(() => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('mousedown', onDocDown, true);
        document.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onScroll);
      }
    });

    // 外部改值（点候选后重存、切换行）同步显示；正在选的时候不打扰
    watch(() => props.modelValue, v => {
      if (open.value) return;
      const s = norm(v);
      kw.value = s; picked = s;
    });

    return { root, panel, open, hi, kw, list, show, close, onInput, pick, move, choose };
  },
  template: `<div class="wb-auxpick" ref="root">
    <input :class="inputClass" :value="kw" :disabled="disabled" :placeholder="placeholder"
      autocomplete="off" spellcheck="false"
      @focus="show" @input="onInput"
      @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)"
      @keydown.enter.prevent="choose" @keydown.esc.prevent="close" @keydown.tab="close">
    <ul v-if="open" ref="panel" class="wb-auxpick__list" role="listbox">
      <li v-if="!list.length" class="wb-auxpick__msg">没有匹配的档案</li>
      <li v-for="(o, i) in list" :key="o.code || o.name" class="wb-auxpick__opt" :class="{ 'is-hi': i === hi }"
        role="option" :aria-selected="i === hi" :title="(o.code || '') + (o.name || '')"
        @mousedown.prevent="pick(o)" @mouseenter="hi = i">{{ o.name }}</li>
    </ul>
  </div>`,
};
