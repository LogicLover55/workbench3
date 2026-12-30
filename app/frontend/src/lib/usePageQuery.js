import { computed, reactive, ref, watch, onScopeDispose } from '../vue.js';
import { app, storage, modulePeriod, setModulePeriod, periodChosen } from '../stores/app.js';
import { navigate } from '../router.js';
import { findArray, matchText, safe } from './pick.js';
import { loadPageSize, savePageSize } from './pager.js';
import { createPageLoader } from './pageLoader.js';

/** 从同一份快照生成请求和缓存键。共用 source 的本地视图不因切换子页签而重复取数。 */
export function pageRequest(tab, context, pg, view, where) {
  const query = { ...context.query };
  const ctx = { ...context, query };
  const params = tab.paged ? { ...pg, keyword: pg.keyword || null, view, ...where } : null;
  // OA 深链还可指定账簿、业务月和目标行。不同参数组合不能共用响应。
  const key = JSON.stringify([
    tab.source || tab.key, ctx.book, ctx.period, ctx.periodChosen, view, params,
    query.book, query.reason, query.status, ctx.period === null ? query.period : null,
    tab.paged ? [query.chip, query.chip2, query.kpi, query.open] : null,
  ]);
  return { key, request: () => tab.load(ctx, params) };
}

/** 每个常驻页面独立拥有查询、分页和缓存。组件只负责呈现以及关闭抽屉。 */
export function usePageQuery({ def, tabs, T, closeDrawer }) {
  const q = () => T.query.value || {};
  const tabOf = key => tabs.find(t => t.key === key) || tabs[0];
  const tabKey = ref(tabOf(q().tab).key);
  const tab = computed(() => tabOf(tabKey.value));
  const tableId = computed(() => def.name + '.' + tab.value.key);
  const st = reactive({ loading: false, error: null, data: null });
  const loader = createPageLoader(st);
  const kpiKey = ref(q().kpi || null);
  const chipKey = ref(q().chip || null);
  const chip2Key = ref(q().chip2 || null);
  const linkPage = () => Number(q().p) > 0 ? Number(q().p) : 1;
  const pg = reactive({
    page: linkPage(), pageSize: loadPageSize(storage, tableId.value),
    sort: null, dir: null, keyword: T.search.value || '',
  });
  const modKey = T.key || def.name;
  const hasPeriod = computed(() => !!(tab.value.period !== undefined ? tab.value.period : def.period));
  const chosen = computed(() => periodChosen(modKey));
  const period = computed(() => {
    if (!hasPeriod.value) return null;
    if (tab.value.periodDefaultAll && !chosen.value) return '';
    return modulePeriod(modKey);
  });
  const pickPeriod = value => setModulePeriod(modKey, value);
  const ctx = () => ({ book: app.book, period: period.value, periodChosen: chosen.value, query: q(), search: T.search.value || '' });

  const allRowsRaw = computed(() => {
    if (!st.data) return [];
    return safe(() => tab.value.rows ? tab.value.rows(st.data, ctx()) : findArray(st.data), []) || [];
  });
  const facets = name => computed(() => {
    const read = tab.value[name];
    return read ? safe(() => read(st.data || {}, allRowsRaw.value, ctx()), []) || [] : [];
  });
  const kpis = facets('kpis'), chipsRaw = facets('chips'), chips2 = facets('chips2');
  const filters = () => [
    kpis.value.find(x => x.key === kpiKey.value),
    chipsRaw.value.find(x => x.key === chipKey.value),
    chips2.value.find(x => x.key === chip2Key.value),
  ].filter(Boolean);
  const rows = computed(() => {
    let result = allRowsRaw.value;
    if (tab.value.paged) return result;
    for (const f of filters()) if (f.filter) result = result.filter(f.filter);
    return T.search.value ? result.filter(r => matchText(r, T.search.value)) : result;
  });
  const total = computed(() => tab.value.paged ? Number(st.data?.total || 0) : rows.value.length);
  const pages = computed(() => tab.value.paged ? Number(st.data?.pages || 1) : 1);

  // 范围可由根页面或子视图声明，也可以随当前筛选动态变化。
  const viewDef = computed(() => {
    const v = tab.value.view !== undefined ? tab.value.view : def.view;
    return typeof v === 'function' ? safe(() => v(ctx()), null) : v || null;
  });
  const viewVal = computed(() => {
    const d = viewDef.value;
    if (!d?.opts?.length) return null;
    const v = q()[d.key || 'view'];
    return d.opts.some(o => o.v === v) ? v : d.opts[0].v;
  });

  let dirty = false, pending = null;
  async function load(force) {
    const t = tab.value;
    if (!T.active.value && !force) { dirty = true; loader.cancel(); return; }
    dirty = false;
    if (!t.load) return loader.load();
    const where = t.paged ? Object.assign({}, ...filters().map(f => f.where)) : null;
    const snapshot = pageRequest(t, ctx(), pg, viewVal.value, where);
    // 同一次点击和随后的路由监听可能都要求刷新，合并相同的进行中请求。
    if (!force && st.loading && pending?.key === snapshot.key) return pending.promise;
    const promise = loader.load({
      ...snapshot, force,
      onLoaded(data) {
        if (t.paged && data?.page && data.page !== pg.page) {
          pg.page = data.page;
          T.setQuery({ p: data.page > 1 ? data.page : null });
        }
      },
    });
    pending = { key: snapshot.key, promise };
    return promise;
  }
  const reload = () => { if (app.booted) load(false); };
  function firstPage(patch = {}) {
    pg.page = 1;
    T.setQuery({ ...patch, p: null });
    if (tab.value.paged) reload();
  }
  function selectTab(key) {
    tabKey.value = key;
    kpiKey.value = chipKey.value = chip2Key.value = null;
    pg.page = 1;
    closeDrawer();
    T.setQuery({ tab: key === tabs[0].key ? null : key, kpi: null, chip: null, chip2: null, p: null, open: null });
  }
  function onView(value) {
    const d = viewDef.value;
    if (!d?.opts?.length) return;
    chip2Key.value = null;
    firstPage({ [d.key || 'view']: value === d.opts[0].v ? null : value, chip2: null });
    if (!tab.value.paged) reload();
  }
  function onKpi(k) {
    if (k.to) { navigate(k.to.key, k.to.query || {}); return; }
    kpiKey.value = kpiKey.value === k.key ? null : k.key;
    firstPage({ kpi: kpiKey.value });
  }
  function onChip(c) {
    chipKey.value = chipKey.value === c.key ? null : c.key;
    chip2Key.value = null;
    firstPage({ chip: chipKey.value, chip2: null });
  }
  function onChip2(c) {
    chip2Key.value = chip2Key.value === c.key ? null : c.key;
    firstPage({ chip2: chip2Key.value });
  }
  function onPage(page) {
    pg.page = page;
    T.setQuery({ p: page > 1 ? page : null, open: null });
    closeDrawer();
    reload();
  }
  function onSize(n) {
    pg.pageSize = n;
    savePageSize(storage, tableId.value, n);
    firstPage();
  }
  function onSort(s) {
    pg.sort = s.dir ? (s.fields || [s.key]).join(',') : null;
    pg.dir = s.dir || null;
    firstPage();
  }

  let kwTimer;
  watch(tabKey, () => {
    clearTimeout(kwTimer);
    pg.keyword = T.search.value || '';
    pg.pageSize = loadPageSize(storage, tableId.value);
    pg.sort = null; pg.dir = null;
  }, { flush: 'sync' });
  watch(() => q().tab, value => {
    const key = tabOf(value).key;
    if (tabKey.value !== key) { tabKey.value = key; closeDrawer(); }
  });
  watch([() => q().kpi, () => q().chip, () => q().chip2, () => q().tab], ([k, c, c2]) => {
    kpiKey.value = k || null;
    chipKey.value = c || null;
    chip2Key.value = c2 || null;
  });
  watch([() => q().reason, () => q().status, () => q().book], () => {
    closeDrawer();
    if (!hasPeriod.value && !q().reason && !q().status && q().period) T.setQuery({ period: null });
  });
  // 有期间条的页面将深链期间写入模块状态，其他页面保留筛选深链里的业务月。
  watch(() => q().period, v => {
    if (v == null || v === '') return;
    if (hasPeriod.value) { pickPeriod(v === 'all' ? '' : v); T.setQuery({ period: null }); }
    else if (!(q().reason || q().status)) T.setQuery({ period: null });
  }, { immediate: true });
  watch([
    tabKey, () => app.booted, () => q().reason, () => q().status, () => q().book,
    () => q().view, () => hasPeriod.value ? null : q().period,
    () => tab.value.paged ? q().kpi : null, () => tab.value.paged ? q().chip : null,
    () => tab.value.paged ? q().chip2 : null, () => q().reason || q().status ? q().open : null,
  ], () => { pg.page = linkPage(); reload(); }, { immediate: true });
  watch(() => q().p, () => {
    if (!tab.value.paged || pg.page === linkPage()) return;
    pg.page = linkPage();
    closeDrawer();
    reload();
  });
  watch([() => app.book, period, () => hasPeriod.value && chosen.value], () => {
    pg.page = 1;
    if (q().p) T.setQuery({ p: null });
    reload();
  });
  watch(() => T.active.value, active => { if (active && dirty) reload(); });
  watch(() => T.search.value, v => {
    clearTimeout(kwTimer);
    if (!tab.value.paged) return;
    kwTimer = setTimeout(() => {
      if ((v || '') !== pg.keyword) { pg.keyword = v || ''; firstPage(); }
    }, 300);
  });
  onScopeDispose(() => { clearTimeout(kwTimer); loader.cancel(); });

  return {
    q, ctx, tabKey, tab, tableId, st, pg, hasPeriod, period, chosen, pickPeriod,
    kpiKey, chipKey, chip2Key, kpis, chipsRaw, chips2, allRowsRaw, rows, total, pages,
    viewDef, viewVal, selectTab, onView, onKpi, onChip, onChip2, onPage, onSize, onSort,
    load, clearCache: loader.clear,
  };
}
