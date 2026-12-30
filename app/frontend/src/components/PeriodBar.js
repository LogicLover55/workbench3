// 期间选择器（Vue 组件重写 2.0 assets/periods.js 的「月份胶囊条」，不拼 HTML）：
//   期间 ‹ 年 › [1][2]…[12] | 全部期间      当前选择：2026 年 11 月
//   P4 二次修订（11-26 11:45）：不再放在页签行上方的全局位置，由各模块在自己的工具栏里放置（pages/_page.js），
//   期间按模块独立保存（stores/app.js#setModulePeriod）；没有期间概念的模块 / 子视图不显示。
//   - 胶囊带当月凭证张数 / 单据数提示；本月有描边标记；无数据的月份字更淡但仍可点（与 2.0 一致，不做禁用以免误导）
//   - 超出账簿期间范围的月份虚线；默认当月（Asia/Shanghai），账簿有范围时取范围内最近期
//   - 键盘：胶囊条内 ←/→ 切换相邻月份
import { computed, ref, watch } from '../vue.js';
import { app } from '../stores/app.js';
import { monthChips, yearsOf, periodText, shiftMonth, shanghaiMonth, PERIOD_RE } from '../lib/period.js';

export default {
  name: 'PeriodBar',
  props: {
    value: { type: String, default: '' },        // 本模块当前期间（'' = 全部期间）
    chosen: { type: Boolean, default: false },   // 本模块本次会话是否手动选过
  },
  emits: ['pick'],
  setup(props, { emit }) {
    const info = computed(() => app.periodInfo || null);
    const year = ref((PERIOD_RE.test(props.value || '') ? props.value : shanghaiMonth()).slice(0, 4));
    watch(() => props.value, p => { if (PERIOD_RE.test(p || '')) year.value = p.slice(0, 4); });
    const years = computed(() => yearsOf(info.value && info.value.range, info.value && info.value.months, props.value));
    const chips = computed(() => monthChips(year.value, info.value && info.value.months, info.value && info.value.range, props.value));
    const yi = computed(() => years.value.indexOf(year.value));
    const canPrev = computed(() => yi.value > 0);
    const canNext = computed(() => yi.value >= 0 && yi.value < years.value.length - 1);
    const stepYear = d => { const i = yi.value + d; if (i >= 0 && i < years.value.length) year.value = years.value[i]; };
    const pick = p => { if (p !== props.value) emit('pick', p); };
    const sub = computed(() => periodText(props.value));
    const fallback = computed(() => {
      const i = info.value; if (!i || props.chosen || !PERIOD_RE.test(props.value || '')) return '';
      if (i.defaultReason === 'after_range') return `本月超出账簿期间范围（${i.range.from} ~ ${i.range.to}），已定位到范围内最近期`;
      if (i.defaultReason === 'before_range') return `本月早于账簿起始期间 ${i.range.from}，已定位到起始期间`;
      return '默认当月';
    });
    const rangeText = computed(() => (info.value && info.value.range ? `账簿期间 ${info.value.range.from} ~ ${info.value.range.to}` : ''));
    function onKey(e) {
      if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.altKey || e.ctrlKey || e.metaKey) return;
      if (!PERIOD_RE.test(props.value || '')) return;
      e.preventDefault(); e.stopPropagation();
      pick(shiftMonth(props.value, e.key === 'ArrowLeft' ? -1 : 1));
    }
    return { year, years, chips, canPrev, canNext, stepYear, pick, sub, fallback, rangeText, onKey };
  },
  template: `<div class="wb-period" role="group" aria-label="期间" data-slot="period-bar" @keydown="onKey">
    <span class="wb-period__label">期间</span>
    <div class="wb-period__year">
      <button type="button" class="wb-mbtn wb-mbtn--nav" :disabled="!canPrev" aria-label="上一年" @click="stepYear(-1)">‹</button>
      <span class="wb-period__y">{{ year }}</span>
      <button type="button" class="wb-mbtn wb-mbtn--nav" :disabled="!canNext" aria-label="下一年" @click="stepYear(1)">›</button>
    </div>
    <div class="wb-mbar">
      <button v-for="c in chips" :key="c.period" type="button" class="wb-mbtn" :data-on="c.on ? '1' : null" :data-now="c.now ? '1' : null"
        :data-empty="c.empty ? '1' : null" :data-out="c.out ? '1' : null" :aria-pressed="c.on ? 'true' : 'false'" :title="c.title" @click="pick(c.period)">{{ c.label }}</button>
      <span class="wb-msep" aria-hidden="true"></span>
      <button type="button" class="wb-mbtn wb-mbtn--q" :data-on="!value ? '1' : null" :aria-pressed="!value ? 'true' : 'false'" title="不按期间筛选" @click="pick('')">全部期间</button>
    </div>
    <div v-if="fallback || rangeText" class="wb-msub"><span v-if="fallback" class="wb-msub__note">{{ fallback }}</span><span v-if="rangeText" class="wb-msub__range">{{ rangeText }}</span></div>
  </div>`,
};
