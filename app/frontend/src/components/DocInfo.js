// 2026-12-25：单据「主要信息」区块（详情最上方）。
//   数据来自 GET /api/v3/docs/:id/form（按 oa-flow-layout.json 各流程类型字段表组装）：
//   所有单据显示 summary（该类型的重点字段：报销类型/事由/对方单位/开票金额/合同信息…）；
//   非账务类流程（flowKind=document）再显示完整 OA 表单主要字段（fields）。
//   文案与字段名全部由后端给，前端不写死任何业务字段清单。
import { ref, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError } from '../stores/app.js';
import KeyValue from './KeyValue.js';
import PageState from './PageState.js';

export default {
  name: 'DocInfo',
  components: { KeyValue, PageState },
  props: { oaId: { type: [String, Number], required: true } },
  setup(props) {
    const st = ref({ loading: true, error: '', data: null });
    let seq = 0;
    async function load() {
      const my = ++seq;
      st.value = { loading: true, error: '', data: null };
      try {
        const d = await api.v3.docForm(props.oaId);
        if (my === seq) st.value = { loading: false, error: '', data: d };
      } catch (e) {
        if (my === seq) st.value = { loading: false, error: friendlyError(e), data: null };
      }
    }
    watch(() => props.oaId, load, { immediate: true });
    const toKV = list => {
      const o = {};
      for (const it of (list || [])) if (it && it.label) o[it.label] = it.value == null ? '' : it.value;
      return o;
    };
    return { st, toKV };
  },
  template: `<div class="wb-docinfo">
    <PageState v-if="st.loading" state="loading" />
    <PageState v-else-if="st.error" state="error" :message="st.error" />
    <template v-else-if="st.data">
      <template v-if="st.data.summary && st.data.summary.length">
        <p class="wb-sec">主要信息</p>
        <KeyValue :data="toKV(st.data.summary)" />
      </template>
      <template v-if="st.data.flowKind === 'document' && st.data.fields && st.data.fields.length">
        <p class="wb-sec">OA 表单</p>
        <KeyValue :data="toKV(st.data.fields)" />
      </template>
    </template>
  </div>`,
};
