// 操作记录（2026-12-21 B5 / C3）—— 按批聚合 + 重复操作提示
import { ref, onMounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError } from '../stores/app.js';
import PageState from './PageState.js';

export default {
  name: 'OperationLogPanel',
  components: { PageState },
  setup() {
    const st = ref({ loading: true, error: '', data: null });
    async function load() {
      st.value = { loading: true, error: '', data: null };
      try { st.value = { loading: false, error: '', data: await api.v3.operationLog({ limit: 120 }) }; }
      catch (e) { st.value = { loading: false, error: friendlyError(e), data: null }; }
    }
    onMounted(load);
    function sumText(s) {
      if (!s) return '';
      if (typeof s === 'string') return s;
      return [s.label, s.total != null ? `共 ${s.total}` : '', s.rules ? s.rules.join('、') : '', s.groups != null ? `${s.groups} 组` : ''].filter(Boolean).join(' · ');
    }
    function detailText(it) {
      const a = it.after || {};
      if (typeof a === 'object') {
        if (a.note) return a.note;
        if (a.summary) return a.summary;
        if (a.updated != null) return `更新 ${a.updated}`;
      }
      return it.objectType + ' ' + it.objectId;
    }
    return { st, load, sumText, detailText };
  },
  template: `<div class="wb-oplog" data-view="operation-log">
    <div class="wb-page__actions"><button type="button" class="wb-btn" @click="load">刷新</button></div>
    <PageState v-if="st.loading" state="loading" />
    <PageState v-else-if="st.error" state="error" :message="st.error" :on-retry="load" />
    <template v-else-if="st.data">
      <section v-if="st.data.repetition && st.data.repetition.hints.length" class="wb-oplog__hints">
        <h4 class="wb-sec">重复操作提示（近 {{ st.data.repetition.days }} 天）</h4>
        <ul>
          <li v-for="h in st.data.repetition.hints" :key="h.operationType + '|' + h.objectType">
            <b>{{ h.operationType }}</b> × {{ h.count }} 次：{{ h.suggestion }}
          </li>
        </ul>
        <p class="wb-page__note">{{ st.data.repetition.note }}</p>
      </section>
      <h4 class="wb-sec">按批查看（{{ st.data.batches.length }} 批）</h4>
      <table class="wb-table" v-if="st.data.batches.length">
        <thead><tr><th>批次</th><th>摘要</th><th class="wb-seq__num">明细条数</th><th>时间</th></tr></thead>
        <tbody>
          <tr v-for="b in st.data.batches" :key="b.batchId">
            <td>{{ b.batchId }}</td><td>{{ sumText(b.summary) || '（无摘要）' }}</td><td class="wb-seq__num">{{ b.count }}</td><td>{{ b.operatedAt }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="wb-page__note">还没有带批次标记的操作记录。</p>
      <h4 class="wb-sec">最近操作（{{ st.data.items.length }} 条）</h4>
      <table class="wb-table" v-if="st.data.items.length">
        <thead><tr><th>时间</th><th>操作</th><th>对象</th><th>说明</th><th>操作人</th></tr></thead>
        <tbody>
          <tr v-for="it in st.data.items" :key="it.id">
            <td>{{ it.operatedAt }}</td><td>{{ it.operationType }}</td><td>{{ it.objectType }} {{ it.objectId }}</td><td>{{ detailText(it) }}</td><td>{{ it.operator }}</td>
          </tr>
        </tbody>
      </table>
      <p class="wb-page__note">{{ st.data.note }}</p>
    </template>
  </div>`,
};
