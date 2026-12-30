// 单据全链路：横向时间线 OA→发票→NCC 凭证→易税→回写（金额/状态/来源）+ 三方逐行对比 + 阻断原因与裁决/fact
import { ref, watch, computed } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError, app } from '../stores/app.js';
import Money from './Money.js';
import StatusBadge from './StatusBadge.js';
import PageState from './PageState.js';
import RefList from './RefList.js';
import VoucherPreview from './VoucherPreview.js';
import Badge from './Badge.js';
import { yuan } from '../lib/format.js';
import { codeText } from '../lib/labels.js';

const STATE = { done: '完成', current: '进行中', todo: '未开始', blocked: '阻断', skip: '不适用', unknown: '不明' };

export default {
  name: 'DocChain',
  components: { Money, StatusBadge, PageState, RefList, VoucherPreview, Badge },
  props: { oaId: { type: [String, Number], required: true } },
  emits: ['loaded'],
  setup(props, { emit }) {
    const st = ref({ loading: true, error: '', data: null });
    let seq = 0;
    async function load() {
      const my = ++seq; st.value = { loading: true, error: '', data: null };
      try { const d = await api.v3.chain(props.oaId); if (my === seq) { st.value = { loading: false, error: '', data: d }; emit('loaded', d); } }
      catch (e) { if (my === seq) st.value = { loading: false, error: friendlyError(e), data: null }; }
    }
    watch(() => props.oaId, load, { immediate: true });
    const stateText = s => STATE[s] || s;
    const ui = computed(() => (app.labels && app.labels.ui) || {});
    // 三方对比（P4 修订）：合计行严格比对；明细按业务键分组——按票号 / 按费用项目·科目映射 / 未对齐（不计差额）；差额一律按元
    const cmp = computed(() => (st.value.data && st.value.data.compare) || null);
    const total = computed(() => (cmp.value ? { ...cmp.value.total, label: '合计' } : null));
    const groups = computed(() => (cmp.value && Array.isArray(cmp.value.groups) ? cmp.value.groups.filter(g => g.rows.length) : []));
    const toneOf = r => (r.diffCents ? 'danger' : (r.diffCents === 0 ? 'ok' : null));
    const diffText = r => (r.diffCents ? '差 ' + yuan(r.diffCents) + ' 元' : '');
    const tolText = computed(() => (cmp.value ? yuan(cmp.value.toleranceCents || 0) : ''));
    const bookText = k => codeText(app.labels, k) || k;
    return { st, stateText, total, groups, toneOf, diffText, tolText, ui, load, bookText };
  },
  template: `<div class="wb-chain">
    <PageState v-if="st.loading" state="loading" />
    <PageState v-else-if="st.error" state="error" :message="st.error" />
    <template v-else-if="st.data">
      <p class="wb-sec">处理进度</p>
      <ol class="wb-flow">
        <li v-for="s in st.data.steps" :key="s.key" class="wb-flow__step" :data-state="s.state">
          <div class="wb-flow__name">{{ s.label }}</div>
          <div class="wb-flow__state">{{ stateText(s.state) }}</div>
          <div class="wb-flow__amt"><Money :cents="s.amountCents" /></div>
          <div class="wb-flow__meta">{{ s.status }}</div>
          <div class="wb-flow__src" :title="s.source">{{ s.source }}</div>
        </li>
      </ol>

      <template v-if="st.data.blockers.length">
        <p class="wb-sec">阻断原因</p>
        <ul class="wb-blockers">
          <li v-for="b in st.data.blockers" :key="b.key" class="wb-blocker" :data-column="b.column" :data-grey="b.grey ? '1' : null">
            <div class="wb-blocker__head"><Badge :label="b.label" :tone="b.grey ? 'muted' : (b.column === 'wait' ? 'warn' : 'danger')" /></div>
            <p v-if="b.desc" class="wb-blocker__desc">{{ b.desc }}</p>
            <ul v-if="b.details.length" class="wb-blocker__details"><li v-for="(d, i) in b.details" :key="i">{{ d.docNo }}：{{ d.reason }}</li></ul>
            <RefList :refs="b.refs" />
          </li>
        </ul>
      </template>

      <p class="wb-sec">三方对比（容差 {{ tolText }} 元）</p>
      <table class="wb-table wb-table--compare" data-view="compare3">
        <thead><tr><th>对齐依据</th><th data-align="right">OA 表单 / 附件票</th><th data-align="right">NCC 凭证</th><th data-align="right">易税明细</th><th data-align="right">差额（元）</th></tr></thead>
        <tbody>
          <tr v-if="total" :data-tone="toneOf(total)" data-kind="total">
            <td>{{ total.label }}<div class="wb-cell-sub">严格比对</div></td>
            <td data-align="right"><Money :cents="total.oa" /></td>
            <td data-align="right"><Money :cents="total.ncc" /></td>
            <td data-align="right"><Money :cents="total.yishui" /></td>
            <td data-align="right"><span v-if="total.diffCents" class="wb-diffcell">{{ diffText(total) }}</span><span v-else-if="total.diffCents === 0" class="wb-diffok">一致</span><span v-else>--</span></td>
          </tr>
        </tbody>
        <tbody v-for="g in groups" :key="g.key" :data-group="g.key">
          <tr class="wb-cmp-grp"><th colspan="5">{{ g.label }}<span class="wb-cmp-grp__n">{{ g.rows.length }} 行</span></th></tr>
          <tr v-for="r in g.rows" :key="r.key" :data-tone="g.key === 'unaligned' ? 'muted' : toneOf(r)" data-kind="line" :data-group="g.key">
            <td>{{ r.label }}<div v-if="r.note" class="wb-cell-sub">{{ r.note }}</div></td>
            <td data-align="right"><Money :cents="r.oa" /><div v-if="r.oaLabel" class="wb-cell-sub" :data-ref="r.oaRef ? '1' : null">{{ r.oaLabel }}</div></td>
            <td data-align="right"><Money :cents="r.ncc" /><div v-if="r.nccLabel" class="wb-cell-sub" :data-ref="r.nccRef ? '1' : null">{{ r.nccLabel }}</div></td>
            <td data-align="right"><Money :cents="r.yishui" /><div v-if="r.yishuiLabel" class="wb-cell-sub" :data-ref="r.yishuiRef ? '1' : null">{{ r.yishuiLabel }}</div></td>
            <td data-align="right"><span v-if="g.key === 'unaligned'" class="wb-cell-sub">不计差额</span><span v-else-if="r.diffCents" class="wb-diffcell">{{ diffText(r) }}</span><span v-else-if="r.diffCents === 0" class="wb-diffok">一致</span><span v-else>--</span></td>
          </tr>
        </tbody>
      </table>
      <ul v-if="st.data.compare.notes && st.data.compare.notes.length" class="wb-cmp-notes"><li v-for="(n, i) in st.data.compare.notes" :key="i">{{ n }}</li></ul>

      <template v-if="st.data.events && st.data.events.length">
        <p class="wb-sec">写入外部系统的记录（共 {{ st.data.events.length }} 条）</p>
        <table class="wb-table" data-view="outbox">
          <thead><tr><th>时间</th><th>系统</th><th>动作</th><th>对象</th><th>结果</th><th>备注</th></tr></thead>
          <tbody>
            <tr v-for="e in st.data.events" :key="e.id" :data-tone="e.tone">
              <td>{{ e.at }}</td>
              <td>{{ e.targetName }}</td>
              <td>{{ e.actionLabel }}</td>
              <td>{{ e.objectId }}</td>
              <td>{{ e.statusLabel }}</td>
              <td>{{ e.note || '' }}</td>
            </tr>
          </tbody>
        </table>
      </template>

      <template v-for="v in st.data.vouchers" :key="v.id">
        <p class="wb-sec">凭证分录 · {{ bookText(v.book) }} {{ v.fiscalYear }}-{{ v.period }} 第 {{ v.voucherNo }} 号</p>
        <VoucherPreview :lines="v.lines" />
      </template>
    </template>
  </div>`,
};
