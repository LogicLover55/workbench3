// 分页条（服务端分页）：共 N 条 · 第 a–b 条 · 每页 [50] 条 · ‹ 1 … 4 5 6 … 12 › · 跳至 [ ] 页
//   每页条数由页面按表保存在 localStorage（lib/pager.js），这里只发事件
import { computed, ref } from '../vue.js';
import { pageList, rangeText, PAGE_SIZES } from '../lib/pager.js';

export default {
  name: 'Pager',
  props: {
    page: { type: Number, default: 1 },
    pageSize: { type: Number, default: 50 },
    total: { type: Number, default: 0 },
    pages: { type: Number, default: 1 },
    sizes: { type: Array, default: () => PAGE_SIZES },
    loading: { type: Boolean, default: false },
  },
  emits: ['page', 'size'],
  setup(props, { emit }) {
    const list = computed(() => pageList(props.page, props.pages));
    const text = computed(() => rangeText(props.page, props.pageSize, props.total));
    const jump = ref('');
    const go = p => { const n = Math.min(Math.max(1, Number(p) || 1), props.pages || 1); if (n !== props.page) emit('page', n); };
    const doJump = () => { if (jump.value !== '') go(jump.value); jump.value = ''; };
    return { list, text, jump, go, doJump };
  },
  template: `<nav class="wb-pager" aria-label="分页" data-slot="pager" :data-loading="loading ? '1' : null">
    <span class="wb-pager__total">{{ text }}</span>
    <label class="wb-pager__size">每页
      <select :value="pageSize" aria-label="每页条数" @change="$emit('size', Number($event.target.value))">
        <option v-for="s in sizes" :key="s" :value="s">{{ s }}</option>
      </select> 条</label>
    <div class="wb-pager__pages">
      <button type="button" class="wb-pager__btn" :disabled="page <= 1" aria-label="上一页" @click="go(page - 1)">‹</button>
      <template v-for="(p, i) in list" :key="i">
        <span v-if="p === '…'" class="wb-pager__gap">…</span>
        <button v-else type="button" class="wb-pager__btn" :aria-current="p === page ? 'page' : null" @click="go(p)">{{ p }}</button>
      </template>
      <button type="button" class="wb-pager__btn" :disabled="page >= pages" aria-label="下一页" @click="go(page + 1)">›</button>
    </div>
    <label class="wb-pager__jump">跳至 <input v-model="jump" type="number" min="1" :max="pages" aria-label="跳至页码" @keydown.enter.prevent="doJump"> 页</label>
  </nav>`,
};
