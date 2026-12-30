// 首页三栏待办：需要你决定 / 等数据 / 自动处理中·已完成（分栏与文案全部来自 GET /api/v3/todo-board）
import { computed } from '../vue.js';
import { navigate } from '../router.js';
import { countText } from '../lib/format.js';
import RefList from './RefList.js';

export default {
  name: 'TodoBoard',
  components: { RefList },
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['open', 'reload'],
  setup(props) {
    const cols = computed(() => (props.data && props.data.columns) || []);
    const go = it => navigate('exceptions', { reason: it.key });
    return { cols, go, n: countText };
  },
  template: `<div class="wb-todo" data-view="todo-board">
    <section v-for="c in cols" :key="c.key" class="wb-todo__col" :data-column="c.key">
      <header class="wb-todo__head"><h2>{{ c.label }}</h2><span class="wb-todo__note">{{ c.note }}</span></header>
      <ul v-if="c.key !== 'auto'" class="wb-todo__list">
        <li v-for="it in c.items" :key="it.key" class="wb-todo__item">
          <button type="button" class="wb-todo__btn" @click="go(it)">
            <span class="wb-todo__count">{{ n(it.count) }}</span><span class="wb-todo__unit">{{ it.unit }}</span>
            <span class="wb-todo__label">{{ it.label }}</span>
          </button>
          <p v-if="it.missing" class="wb-todo__line"><b>缺什么</b>{{ it.missing }}</p>
          <p v-if="it.after" class="wb-todo__line"><b>补完后</b>{{ it.after }}</p>
          <p v-if="!it.missing && it.desc" class="wb-todo__line">{{ it.desc }}</p>
          <RefList :refs="it.refs" />
        </li>
        <li v-if="!c.items.length" class="wb-todo__empty">没有待处理事项</li>
      </ul>
      <ul v-else class="wb-todo__counts">
        <li v-for="it in c.items" :key="it.key" :data-grey="it.grey ? '1' : null"><span class="wb-todo__count">{{ n(it.count) }}</span><span class="wb-todo__unit">{{ it.unit }}</span><span class="wb-todo__label">{{ it.label }}</span></li>
      </ul>
    </section>
  </div>`,
};
