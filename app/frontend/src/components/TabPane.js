// 页签面板：每个已打开模块一个常驻实例（切换只隐藏，关闭才销毁，与 2.0 iframe 方案同语义）
//   保留各自的筛选、选中行、抽屉状态（组件实例常驻）；滚动位置在隐藏前记录、显示后恢复
import { computed, watch, nextTick, ref } from '../vue.js';
import { routeOf } from '../router.js';
import { provideTab } from '../stores/tabctx.js';
import { app } from '../stores/app.js';

const SCROLLERS = '.wb-page__left, .wb-table-scroll, .wb-drawer__body, .wb-card__list, .wb-scroll';

export default {
  name: 'TabPane',
  props: { tabKey: { type: String, required: true } },
  setup(props) {
    const ctx = provideTab(props.tabKey);
    const comp = computed(() => (routeOf(props.tabKey) || {}).component || null);
    // 2026-12-11：同步完成后重建当前页签（app.reloadSeq 变化），页面数据立即变成本次落库的版本；
    // 其它页签的 nonce 不动 —— 它们在切回来时保持原筛选与滚动。
    const nonce = ref(0);
    watch(() => app.reloadSeq, () => { if (ctx.active.value) nonce.value += 1; });
    const compKey = computed(() => `${props.tabKey}:${nonce.value}`);
    const el = ref(null);
    let saved = [];
    watch(() => ctx.active.value, (on, was) => {
      if (!el.value) return;
      if (was && !on) saved = [...el.value.querySelectorAll(SCROLLERS)].map(x => [x.scrollTop, x.scrollLeft]);
      if (on && !was) nextTick(() => { const list = el.value ? [...el.value.querySelectorAll(SCROLLERS)] : []; saved.forEach((s, i) => { if (list[i]) { list[i].scrollTop = s[0]; list[i].scrollLeft = s[1]; } }); });
    }, { flush: 'pre' });
    return { comp, compKey, ctx, el };
  },
  template: `<section ref="el" class="wb-pane" role="tabpanel" :id="'wb-pane-' + tabKey" :aria-labelledby="'wb-tab-' + tabKey" :data-tab="tabKey" v-show="ctx.active.value">
    <component v-if="comp" :is="comp" :key="compKey" />
  </section>`,
};
