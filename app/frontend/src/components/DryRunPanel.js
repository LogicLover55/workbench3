// 外部写演练面板（P5）：点写按钮旁的"演练"→ 调网关 GET 预览，显示将要发送的完整报文与校验结果。
//   明确标注"演练·未发送"、并行期写权归 2.1；面板内没有任何真实写入入口（只发 GET）。
import { reactive, watch, computed } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, friendlyError } from '../stores/app.js';

const idOf = r => (r && (r.oaId ?? r.oa_id ?? r.id ?? r.voucherId ?? r.draftId)) ?? '';

export default {
  name: 'DryRunPanel',
  props: {
    open: { type: Boolean, default: false },
    writeKey: { type: String, default: '' },
    title: { type: String, default: '' },
    rows: { type: Array, default: () => [] },
  },
  emits: ['close'],
  setup(props) {
    const st = reactive({ loading: false, error: '', data: null, rb: null, rbLoading: false, rbError: '', expanded: {} });
    const ui = computed(() => (app.labels && app.labels.ui) || {});
    const ids = () => props.rows.map(idOf).filter(x => x !== '' && x != null).map(String);
    async function load() {
      st.loading = true; st.error = ''; st.data = null; st.rb = null; st.rbError = ''; st.expanded = {};
      try { st.data = await api.v3.gatewayPreview(props.writeKey, ids()); }
      catch (e) { st.error = friendlyError(e); }
      finally { st.loading = false; }
    }
    async function loadReadback() {
      st.rbLoading = true; st.rbError = '';
      try { st.rb = await api.v3.gatewayReadback(props.writeKey, ids()); }
      catch (e) { st.rbError = friendlyError(e); }
      finally { st.rbLoading = false; }
    }
    watch(() => [props.open, props.writeKey, props.rows], ([o]) => { if (o) load(); }, { immediate: true });
    const toggle = i => { st.expanded = { ...st.expanded, [i]: !st.expanded[i] }; };
    const pretty = v => JSON.stringify(v, null, 2);
    const statusText = s => (s === 'ready' ? '检查通过（仅预览）' : (s === 'noop' ? '已是目标状态（无需写入）' : (ui.value.blockedLabel || '')));
    return { st, ui, load, loadReadback, toggle, pretty, statusText };
  },
  template: `<div v-if="open" class="wb-confirm wb-dry" role="dialog" aria-modal="true" :aria-label="title" @keydown.esc="$emit('close')">
    <div class="wb-confirm__box wb-dry__box">
      <header class="wb-dry__head">
        <h3 class="wb-confirm__title">{{ title }}</h3>
        <span class="wb-dry__badge" data-dry="1">{{ (st.data && st.data.banner) || ui.dryRunBanner }}</span>
      </header>
      <p class="wb-confirm__ro">{{ ui.dryRunNote }}</p>
      <p v-if="st.loading" class="wb-page__note">正在生成预览…</p>
      <p v-else-if="st.error" class="wb-dry__err">{{ st.error }}</p>
      <template v-else-if="st.data">
        <p class="wb-page__note">{{ st.data.ownerHint }}</p>
        <p v-if="st.data.local" class="wb-page__note">{{ st.data.note }}</p>
        <ul v-if="st.data.blockers.length" class="wb-dry__blockers"><li v-for="(b, i) in st.data.blockers" :key="'b' + i">{{ b }}</li></ul>
        <p v-if="st.data.items.length" class="wb-page__note">共 {{ st.data.summary.total }} 个写入请求：检查通过 {{ st.data.summary.ready }}，不能执行 {{ st.data.summary.blocked }}<template v-if="st.data.summary.noop">，已是目标状态 {{ st.data.summary.noop }}</template>（均未发送）</p>
        <ol class="wb-dry__list">
          <li v-for="(it, i) in st.data.items" :key="i" class="wb-dry__item" :data-state="it.status">
            <div class="wb-dry__row">
              <span class="wb-dry__state" :data-state="it.status">{{ statusText(it.status) }}</span>
              <span class="wb-dry__label">{{ it.label }}</span>
              <span class="wb-dry__act">{{ it.preview ? it.preview.label : (it.target + ' · ' + it.action) }}</span>
              <button type="button" class="wb-btn" @click="toggle(i)">{{ st.expanded[i] ? '收起详情' : '查看详情' }}</button>
            </div>
            <ul v-if="it.blockers.length" class="wb-dry__blockers"><li v-for="(b, j) in it.blockers" :key="j">{{ b }}</li></ul>
            <ul v-if="it.warnings.length" class="wb-dry__warns"><li v-for="(w, j) in it.warnings" :key="j">{{ w }}</li></ul>
            <div v-if="st.expanded[i] && it.preview" class="wb-dry__detail">
              <p class="wb-page__note">写入后要核对的内容：{{ it.preview.verifyPlan }}</p>
              <p v-if="it.preview.throttle" class="wb-page__note">写入间隔：{{ it.preview.throttle.scope }} ≥ {{ it.preview.throttle.intervalMs }} 毫秒</p>
              <p class="wb-page__note">请求标识：<code>{{ it.preview.requestHash }}</code></p>
              <pre class="wb-dry__pre">{{ pretty(it.preview.request) }}</pre>
              <p v-if="it.local" class="wb-page__note">本地现有数据（非实时读取）：</p>
              <pre v-if="it.local" class="wb-dry__pre">{{ pretty(it.local) }}</pre>
            </div>
          </li>
        </ol>
        <section v-if="st.rb" class="wb-dry__rb">
          <h4 class="wb-dry__sub">{{ ui.readbackLabel }}</h4>
          <p class="wb-page__note">{{ st.rb.note }}</p>
          <div v-for="(x, i) in st.rb.items" :key="'r' + i" class="wb-dry__detail">
            <p class="wb-page__note">{{ x.label }}</p>
            <p class="wb-page__note">{{ x.rule }}</p>
            <pre class="wb-dry__pre">{{ pretty({ 写入前读取: x.preRead, 写入后核对: x.verifyQuery, 结果未知时核对: x.resolveQuery }) }}</pre>
          </div>
        </section>
        <p v-if="st.rbError" class="wb-dry__err">{{ st.rbError }}</p>
      </template>
      <div class="wb-confirm__actions">
        <button v-if="st.data && st.data.items.length" type="button" class="wb-btn" :disabled="st.rbLoading" @click="loadReadback">{{ ui.readbackLabel }}</button>
        <button type="button" class="wb-btn" @click="$emit('close')">关闭</button>
      </div>
    </div>
  </div>`,
};
