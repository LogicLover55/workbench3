// 口径说明（2026-12-20 阶段 5）—— 设置 →「口径说明」页签：搜索 + 按范围分组 + 就地抽屉 + 离线导出
// 深链：设置页地址带 k=K-74 时直接打开对应抽屉
import { ref, computed, watch, onMounted } from '../vue.js';
import { api, downloadFile } from '../api/endpoints.js';
import CaliberDrawer from './CaliberDrawer.js';
import FixHint from './FixHint.js';

export default {
  name: 'CalibersPanel',
  components: { CaliberDrawer, FixHint },
  props: { data: { default: null }, ctx: { type: Object, default: () => ({}) } },
  setup(props) {
    const q = ref('');
    const scope = ref('');
    const st = ref(null);
    const loading = ref(false);
    const err = ref('');
    const errCode = ref('');
    const openId = ref('');
    const exporting = ref(false);
    let searchTimer = null;

    async function load() {
      loading.value = true; err.value = ''; errCode.value = '';
      try { st.value = await api.meta.calibers({ q: q.value, scope: scope.value }); }
      catch (e) { err.value = (e && e.message) || '加载失败'; errCode.value = (e && e.code) || ''; }
      finally { loading.value = false; }
    }
    function onSearch() {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(load, 220);
    }
    function open(id) { openId.value = String(id || ''); }
    function close() { openId.value = ''; }
    async function exportMd() {
      exporting.value = true; err.value = '';
      try { await downloadFile('/api/meta/calibers.md', { q: q.value, scope: scope.value }, '口径说明'); }
      catch (e) { err.value = (e && e.message) || '导出失败'; }
      finally { exporting.value = false; }
    }

    const groups = computed(() => {
      const items = (st.value && st.value.items) || [];
      const map = new Map();
      for (const c of items) {
        const k = c.scope || '其他';
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(c);
      }
      return [...map.entries()].map(([scopeName, arr]) => ({ scope: scopeName, items: arr }));
    });

    watch(() => props.ctx && props.ctx.query && props.ctx.query.k, k => { if (k) open(k); }, { immediate: true });
    onMounted(load);

    return { q, scope, st, loading, err, errCode, openId, exporting, load, onSearch, open, close, exportMd, groups };
  },
  template: `<div class="wb-cal" data-calibers>
    <div class="wb-cal__bar">
      <label class="wb-cal__field wb-cal__field--wide">搜索口径
        <input type="search" v-model="q" placeholder="输入科目码、关键词或编号，例如 5501 / 垫资缺口 / K-74" @input="onSearch" @keyup.enter="load">
      </label>
      <label class="wb-cal__field">适用范围
        <select v-model="scope" @change="load">
          <option value="">全部</option>
          <option v-for="s in (st ? st.scopes : [])" :key="s.scope" :value="s.scope">{{ s.scope }}（{{ s.count }}）</option>
        </select>
      </label>
      <div class="wb-cal__acts">
        <button type="button" class="wb-btn" :disabled="loading" @click="load">{{ loading ? '查询中…' : '查询' }}</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="exporting" @click="exportMd">{{ exporting ? '导出中…' : '导出当前清单' }}</button>
      </div>
    </div>
    <p v-if="st" class="wb-cal__meta">版本 {{ st.version }} · 生成日期 {{ st.generated }} · 当前显示 {{ st.total }} 条 / 全部 {{ st.allTotal }} 条</p>
    <p v-if="err" class="wb-cal__err">{{ err }}</p>
    <FixHint v-if="err && errCode" :code="errCode" />
    <div v-if="!groups.length && !loading" class="wb-cal__empty">没有匹配的口径</div>
    <section v-for="g in groups" :key="g.scope" class="wb-cal__group">
      <h4 class="wb-cal__gtitle">{{ g.scope }}<small>{{ g.items.length }} 条</small></h4>
      <ul class="wb-cal__list">
        <li v-for="c in g.items" :key="c.id">
          <button type="button" class="wb-cal__item" @click="open(c.id)">
            <span class="wb-cal__id">{{ c.id }}</span>
            <b>{{ c.name }}</b>
            <span class="wb-cal__rule">{{ c.rule }}</span>
          </button>
        </li>
      </ul>
    </section>
    <CaliberDrawer :open="!!openId" :id="openId" @close="close" />
  </div>`,
};
