// KPI 条：页首一个主导数字（lead）+ 一排可点击筛选的 KPI（再点一次取消）
import Money from './Money.js';
import { countText } from '../lib/format.js';

export default {
  name: 'KpiBar',
  components: { Money },
  props: {
    lead: { type: Object, default: null },
    items: { type: Array, default: () => [] },
    active: { type: String, default: null },
  },
  emits: ['select'],
  setup(props, { emit }) {
    const fmt = v => (typeof v === 'string' && !/^-?\d+$/.test(v) ? v : countText(v));
    const clickable = k => !!(k.filter || k.to || k.where);
    const pick = k => { if (clickable(k)) emit('select', k); };
    return { fmt, clickable, pick };
  },
  template: `<section class="wb-kpis" data-slot="kpi">
    <div v-if="lead" class="wb-kpi-lead" :data-tone="lead.tone || null">
      <div class="wb-kpi-lead__value"><Money v-if="lead.money" :cents="lead.value" /><template v-else>{{ fmt(lead.value) }}</template></div>
      <div class="wb-kpi-lead__label">{{ lead.label }}</div>
      <div v-if="lead.hint" class="wb-kpi-lead__hint">{{ lead.hint }}</div>
    </div>
    <ul v-if="items.length" class="wb-kpi-list">
      <li v-for="k in items" :key="k.key">
        <button v-if="clickable(k)" type="button" class="wb-kpi" :data-tone="k.tone || null" :aria-pressed="active === k.key ? 'true' : 'false'" :title="k.hint || null" @click="pick(k)">
          <span class="wb-kpi__value"><Money v-if="k.money" :cents="k.value" /><template v-else>{{ fmt(k.value) }}</template></span>
          <span class="wb-kpi__label">{{ k.label }}</span>
        </button>
        <div v-else class="wb-kpi" data-static="1" :data-tone="k.tone || null" :title="k.hint || null">
          <span class="wb-kpi__value"><Money v-if="k.money" :cents="k.value" /><template v-else>{{ fmt(k.value) }}</template></span>
          <span class="wb-kpi__label">{{ k.label }}</span>
        </div>
      </li>
    </ul>
  </section>`,
};
