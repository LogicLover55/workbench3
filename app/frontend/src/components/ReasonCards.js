// 异常中心原因卡片：同一原因一张卡（数量、说明、规则/fact）；可展开清单、导出 Excel；批量处理并行期禁用
import { reactive, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError, toast, app, storage } from '../stores/app.js';
import { useTab } from '../stores/tabctx.js';
import { loadPageSize, savePageSize } from '../lib/pager.js';
import Pager from './Pager.js';
import { countText } from '../lib/format.js';
import { buildXls, downloadText } from '../lib/xls.js';
import Money from './Money.js';
import RefList from './RefList.js';
import WriteButton from './WriteButton.js';
import PageState from './PageState.js';
import DataTable from './DataTable.js';
import { col } from '../pages/_cols.js';

const COLS = [
  col.text('docNo', '单号/票号', ['docNo']), col.text('title', '标题/销方', ['title'], { max: 40 }),
  col.text('books', '账簿', ['bookLabels', 'books'], { format: v => (Array.isArray(v) ? v.join('、') : (v || '--')) }), col.text('month', '期间', ['month']),
  col.money('amountCents', '金额', ['amountCents']), col.text('reason', '原因', ['reason'], { max: 60 }),
];
const XLS = [{ key: 'docNo', label: '单号/票号' }, { key: 'objectType', label: '对象' }, { key: 'title', label: '标题/销方' }, { key: 'books', label: '账簿' }, { key: 'month', label: '期间' }, { key: 'amountCents', label: '金额（元）', money: true }, { key: 'reason', label: '原因' }];

export default {
  name: 'ReasonCards',
  components: { Money, RefList, WriteButton, PageState, DataTable, Pager },
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['open', 'reload'],
  setup(props, { emit }) {
    const T = useTab();
    const open = reactive({});
    const lists = reactive({});      // key → { loading, error, data:{items,total,page,pages}, pageSize, sort, dir }
    const cards = computed(() => (props.data && props.data.items) || []);
    // 展开清单：服务端分页（/api/v3/list/reason-items），每页条数按卡片本地保存
    // 2026-12-07：卡片数量已是"异常记录条数"，清单必须同源走 exception 参数；
    // 灰卡（范围外·不处理）不是异常记录，仍按原因键取数。
    const listParams = (key, extra) => {
      const c = cards.value.find(x => x.key === key) || {};
      return c.source === 'reason' ? { reason: key, ...extra } : { exception: key, ...extra };
    };
    async function fetchPage(key, page) {
      const cur = lists[key] || {}; const pageSize = cur.pageSize || loadPageSize(storage, 'reason.' + key);
      lists[key] = { ...cur, loading: true, error: '', pageSize };
      try {
        const d = await api.v3.list('reason-items', props.ctx, listParams(key, { page, pageSize, sort: cur.sort || null, dir: cur.dir || null }));
        lists[key] = { ...lists[key], loading: false, data: d };
      } catch (e) { lists[key] = { ...lists[key], loading: false, error: friendlyError(e) }; }
    }
    const onPage = (key, p) => fetchPage(key, p);
    const onSize = (key, n) => { savePageSize(storage, 'reason.' + key, n); lists[key] = { ...(lists[key] || {}), pageSize: n }; fetchPage(key, 1); };
    const onSort = (key, s) => { lists[key] = { ...(lists[key] || {}), sort: s.dir ? (s.fields || [s.key]).join(',') : null, dir: s.dir || null }; fetchPage(key, 1); };
    async function toggle(key) { open[key] = !open[key]; if (open[key] && !(lists[key] && lists[key].data)) await fetchPage(key, 1); }
    async function exportXls(c) {
      let items = null;
      try { items = (await api.v3.reasonItems(props.ctx, c.key, c.source === 'reason' ? null : c.key)).items || []; } catch (e) { toast(friendlyError(e), 'danger'); return; }
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      downloadText(`${c.label}_${app.book || '全部'}_${day}.xls`, buildXls(c.label, XLS, items));
    }
    const openRow = r => emit('open', r);
    watch(() => (T.query.value || {}).reason, k => { if (k && !open[k]) toggle(k); }, { immediate: true });
    watch([() => props.ctx && props.ctx.book, () => props.ctx && props.ctx.period], () => { for (const k of Object.keys(lists)) delete lists[k]; for (const k of Object.keys(open)) if (open[k]) fetchPage(k, 1); });
    return { cards, open, lists, toggle, exportXls, openRow, COLS, n: countText, onPage, onSize, onSort };
  },
  template: `<div class="wb-cards" data-view="reason-cards">
    <article v-for="c in cards" :key="c.key" class="wb-card" :data-column="c.column" :data-grey="c.grey ? '1' : null" :data-open="open[c.key] ? '1' : null">
      <header class="wb-card__head">
        <div class="wb-card__count">{{ n(c.count) }}<small>{{ c.unit }}</small></div>
        <div class="wb-card__titles"><h3 class="wb-card__title">{{ c.label }}</h3><div class="wb-card__amt">涉及金额 <Money :cents="c.amountCents" /></div></div>
        <div class="wb-card__actions">
          <button type="button" class="wb-btn" :aria-expanded="open[c.key] ? 'true' : 'false'" @click="toggle(c.key)">{{ open[c.key] ? '收起清单' : '展开清单' }}</button>
          <button type="button" class="wb-btn" @click="exportXls(c)">导出 Excel</button>
          <WriteButton label="批量处理" />
        </div>
      </header>
      <p v-if="c.desc" class="wb-card__desc">{{ c.desc }}</p>
      <p v-if="c.missing" class="wb-card__desc"><b>缺什么</b> {{ c.missing }}；<b>补完后</b> {{ c.after }}</p>
      <RefList :refs="c.refs" />
      <div v-if="open[c.key]" class="wb-card__list">
        <PageState v-if="lists[c.key] && lists[c.key].loading && !lists[c.key].data" state="loading" />
        <PageState v-else-if="lists[c.key] && lists[c.key].error" state="error" :message="lists[c.key].error" />
        <template v-else-if="lists[c.key] && lists[c.key].data">
          <DataTable :rows="lists[c.key].data.items" :columns="COLS" :row-key="r => r.objectType + ':' + r.objectId" :table-id="'reason.' + c.key" :page-size="500" dense server-sort
            :count-text="'本页 ' + lists[c.key].data.items.length + ' 条 / 共 ' + lists[c.key].data.total + ' 条'" :loading="!!lists[c.key].loading" @open="openRow" @sort="onSort(c.key, $event)" />
          <Pager :page="lists[c.key].data.page" :page-size="lists[c.key].pageSize" :total="lists[c.key].data.total" :pages="lists[c.key].data.pages" :loading="!!lists[c.key].loading" @page="onPage(c.key, $event)" @size="onSize(c.key, $event)" />
        </template>
      </div>
    </article>
    <PageState v-if="!cards.length" state="empty" message="当前范围没有异常原因" />
  </div>`,
};
