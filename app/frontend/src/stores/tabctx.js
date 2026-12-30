// 页签上下文：每个页签各自的 查询参数 / 搜索词 / 是否当前（provide → 页面与表格 inject）
//   页面不再读全局 route.query，避免多个页签同时存活时互相串筛选；键盘快捷键只在当前页签生效
import { inject, provide, computed } from '../vue.js';
import { tabs, route, tabOf, setTabQuery, setTabSearch, setQuery } from '../router.js';

const KEY = Symbol('wbTab');

export function provideTab(key) {
  const ctx = {
    key,
    active: computed(() => tabs.active === key),
    query: computed(() => (tabOf(key) || {}).query || {}),
    search: computed(() => (tabOf(key) || {}).search || ''),
    setQuery: patch => setTabQuery(key, patch),
    setSearch: text => setTabSearch(key, text),
  };
  provide(KEY, ctx);
  return ctx;
}

const FALLBACK = {
  key: null,
  active: computed(() => true),
  query: computed(() => route.query),
  search: computed(() => ''),
  setQuery: patch => setQuery(patch),
  setSearch: () => {},
};

/** 页面 / 组件取所在页签；不在页签内（单测、独立渲染）时退回当前页签 */
export function useTab() { return inject(KEY, null) || FALLBACK; }
