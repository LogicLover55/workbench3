// 今日简报（2026-12-07）：总览默认视图。
// 2026-12-21 C1（用户要求）：简报只列两块 ——「今天必须处理的 N 件事」（草稿积压、悬挂写入、异常、
// 已提交未验收等）和「离月结还有几天」；原来那排数据新鲜度 / 今日自动执行 / 各源最后抓取不再铺在这里。
// C2：右上角「收工前 30 秒」一键展开今天还没收口的完整清单（每项带去向）。
import { computed, ref } from '../vue.js';
import { navigate } from '../router.js';
import { countText } from '../lib/format.js';

export default {
  name: 'DailyBrief',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['open', 'reload'],
  setup(props) {
    const d = computed(() => props.data || {});
    const actions = computed(() => d.value.actions || []);
    const eod = computed(() => d.value.eod || []);
    const monthEnd = computed(() => d.value.monthEnd || null);
    const eodOpen = ref(false);

    const go = a => navigate(a.target, a.targetQuery || {});
    const n = countText;
    const monthText = computed(() => {
      const m = monthEnd.value;
      if (!m) return '--';
      if (m.daysLeft === 0) return '今天月结';
      return `还有 ${m.daysLeft} 天`;
    });

    return { d, actions, eod, monthEnd, eodOpen, go, n, monthText };
  },
  template: `<div class="wb-brief" data-view="daily-brief">
    <section class="wb-brief__status">
      <div class="wb-brief__cell" :data-tone="actions.length ? 'warn' : 'ok'">
        <span class="wb-brief__k">今天必须处理</span>
        <span class="wb-brief__v">{{ actions.length }}</span>
        <span class="wb-brief__s">件</span>
      </div>
      <div class="wb-brief__cell" :data-tone="monthEnd && monthEnd.daysLeft <= 3 ? 'warn' : 'ok'">
        <span class="wb-brief__k">离月结</span>
        <span class="wb-brief__v">{{ monthText }}</span>
        <span class="wb-brief__s" v-if="monthEnd">月末 {{ monthEnd.date }}（{{ monthEnd.month }}）</span>
      </div>
      <div class="wb-brief__cell wb-brief__cell--act">
        <button type="button" class="wb-btn" data-variant="primary" @click="eodOpen = !eodOpen">{{ eodOpen ? '收起收工检查' : '收工前 30 秒' }}</button>
      </div>
    </section>

    <section v-if="eodOpen" class="wb-brief__eod" data-view="eod-check">
      <h4 class="wb-brief__eodtitle">今天还没收口的事项（{{ eod.length }}）</h4>
      <ul class="wb-brief__queue">
        <li v-for="a in eod" :key="'e' + a.key">
          <button type="button" class="wb-brief__row" :data-tone="a.tone" @click="go(a)">
            <span class="wb-brief__num">{{ n(a.count) }}</span>
            <span class="wb-brief__unit">{{ a.unit }}</span>
            <span class="wb-brief__label">{{ a.label }}</span>
            <span class="wb-brief__hint">{{ a.hint }}</span>
            <span class="wb-brief__go">去处理</span>
          </button>
        </li>
        <li v-if="!eod.length" class="wb-brief__empty">今天的事项都收口了。</li>
      </ul>
    </section>

    <h4 class="wb-brief__eodtitle">今天必须处理的 {{ actions.length }} 件事</h4>
    <ul class="wb-brief__queue">
      <li v-for="a in actions" :key="a.key">
        <button type="button" class="wb-brief__row" :data-tone="a.tone" @click="go(a)">
          <span class="wb-brief__pri" :data-p="a.priority">P{{ a.priority }}</span>
          <span class="wb-brief__num">{{ n(a.count) }}</span>
          <span class="wb-brief__unit">{{ a.unit }}</span>
          <span class="wb-brief__label">{{ a.label }}</span>
          <span class="wb-brief__hint">{{ a.hint }}</span>
          <span class="wb-brief__go">去处理</span>
        </button>
      </li>
      <li v-if="!actions.length" class="wb-brief__empty">今天没有需要你处理的事。</li>
    </ul>
  </div>`,
};
