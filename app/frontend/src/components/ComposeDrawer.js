// 构成抽屉（2026-12-20 阶段 4）—— 驾驶舱任一指标点开：Σ构成 = 总额，差额显式给出
import { ref, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { yuan } from '../lib/format.js';
import FixHint from './FixHint.js';

// 2026-12-20 阶段 5：指标 → 口径字典编号（与后端 metrics.js#caliberId 同源）
const METRIC_CALIBER_ID = {
  'contract.total': 'K-74', 'invoice.total': 'K-66', 'cost.total': 'K-71',
  'ar.balance': 'K-76', 'ap.balance': 'K-77', 'funds.total': 'K-78', 'plan.exec': 'K-79',
};

export default {
  name: 'ComposeDrawer',
  components: { FixHint },
  props: { open: { type: Boolean, default: false }, book: { type: String, default: '' }, metric: { type: String, default: '' }, asOf: { type: String, default: '' }, label: { type: String, default: '' } },
  emits: ['close', 'caliber'],
  setup(props, { emit }) {
    const data = ref(null);
    const loading = ref(false);
    const err = ref('');
    const errCode = ref('');
    const title = computed(() => props.label || props.metric || '构成');
    const caliberId = computed(() => METRIC_CALIBER_ID[props.metric] || '');

    async function load() {
      if (!props.open || !props.book || !props.metric) return;
      loading.value = true; err.value = ''; errCode.value = ''; data.value = null;
      try { data.value = await api.cockpit.compose({ book: props.book, metric: props.metric, asOf: props.asOf || null }); }
      catch (e) { err.value = (e && e.message) || '加载失败'; errCode.value = (e && e.code) || ''; }
      finally { loading.value = false; }
    }
    watch(() => [props.open, props.metric, props.book, props.asOf], load, { immediate: true });

    const share = g => {
      const t = data.value && data.value.totalCents;
      if (!t) return '--';
      return (Math.round(g.valueCents * 1000 / t) / 10).toFixed(1) + '%';
    };
    return { data, loading, err, errCode, title, caliberId, share, yuan, close: () => emit('close'), openCaliber: () => emit('caliber', caliberId.value) };
  },
  template: `<div v-if="open" class="wb-confirm wb-syncres" role="dialog" aria-modal="true" aria-label="指标构成" data-dialog="compose">
    <div class="wb-confirm__box wb-syncres__box">
      <h3 class="wb-confirm__title">{{ title }} · 构成</h3>
      <p v-if="loading" class="wb-syncres__notes">正在加载构成…</p>
      <p v-else-if="err" class="wb-syncres__errline">{{ err }}</p>
      <FixHint v-if="err && errCode" :code="errCode" />
      <template v-else-if="data">
        <p class="wb-syncres__notes">累计至 {{ data.asOf || '--' }} · 总额 {{ yuan(data.totalCents) }} · 共 {{ data.groups.length }} 组</p>
        <table class="wb-pp__table">
          <thead><tr><th>构成项</th><th class="wb-seq__num">金额</th><th class="wb-seq__num">占比</th></tr></thead>
          <tbody>
            <tr v-for="g in data.groups" :key="g.key">
              <td :title="g.label">{{ g.label }}</td>
              <td class="wb-seq__num">{{ yuan(g.valueCents) }}</td>
              <td class="wb-seq__num">{{ share(g) }}</td>
            </tr>
            <tr v-if="data.diffCents !== 0">
              <td>差异 / 未分配</td>
              <td class="wb-seq__num">{{ yuan(data.diffCents) }}</td>
              <td class="wb-seq__num">--</td>
            </tr>
            <tr>
              <td><b>合计</b></td>
              <td class="wb-seq__num"><b>{{ yuan(data.sumCents) }}</b></td>
              <td class="wb-seq__num">100%</td>
            </tr>
          </tbody>
        </table>
      </template>
      <div class="wb-confirm__actions">
        <button v-if="caliberId" type="button" class="wb-btn" @click="openCaliber">看完整口径</button>
        <button type="button" class="wb-btn" @click="close">关闭</button>
      </div>
    </div>
  </div>`,
};
