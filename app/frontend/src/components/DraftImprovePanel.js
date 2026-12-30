// 模板改进榜（2026-12-21 B3）—— 近 30 天草稿保存时被手改最多的字段 / 模板类型
import { ref, onMounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError } from '../stores/app.js';
import PageState from './PageState.js';

export default {
  name: 'DraftImprovePanel',
  components: { PageState },
  setup() {
    const st = ref({ loading: true, error: '', data: null });
    async function load() {
      st.value = { loading: true, error: '', data: null };
      try { st.value = { loading: false, error: '', data: await api.v3.draftImprovement({ days: 30 }) }; }
      catch (e) { st.value = { loading: false, error: friendlyError(e), data: null }; }
    }
    onMounted(load);
    return { st, load };
  },
  template: `<div class="wb-impr" data-view="draft-improvement">
    <PageState v-if="st.loading" state="loading" />
    <PageState v-else-if="st.error" state="error" :message="st.error" :on-retry="load" />
    <template v-else-if="st.data">
      <p class="wb-page__note">近 {{ st.data.days }} 天保存 {{ st.data.saveCount }} 次，涉及 {{ st.data.editedDrafts }} 张草稿，其中 {{ st.data.withChanged }} 次记录了字段改动。</p>
      <h4 class="wb-sec">被改最多的字段</h4>
      <table class="wb-table" v-if="st.data.fields.length">
        <thead><tr><th>字段</th><th class="wb-seq__num">被改次数</th><th>建议</th></tr></thead>
        <tbody>
          <tr v-for="f in st.data.fields" :key="f.field">
            <td>{{ f.field }}</td><td class="wb-seq__num">{{ f.count }}</td><td>{{ f.suggestion || '核对对应模板配置' }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="wb-page__note">近 30 天还没有记录到字段改动。</p>
      <h4 class="wb-sec">被改最多的模板类型</h4>
      <table class="wb-table" v-if="st.data.templates.length">
        <thead><tr><th>模板 / 来源</th><th class="wb-seq__num">被改次数</th></tr></thead>
        <tbody><tr v-for="t in st.data.templates" :key="t.template"><td>{{ t.template }}</td><td class="wb-seq__num">{{ t.count }}</td></tr></tbody>
      </table>
      <p v-else class="wb-page__note">暂无模板类型统计。</p>
      <p class="wb-page__note">{{ st.data.note }}</p>
    </template>
  </div>`,
};
