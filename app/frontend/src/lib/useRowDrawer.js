import { reactive } from '../vue.js';
import { friendlyError } from '../stores/app.js';

/** 每次打开或刷新都产生新的版本号，同时供详情中的草稿区块重新加载。 */
export function useRowDrawer({ rows, rowKeyOf, detail, ctx }) {
  const drawer = reactive({ open: false, row: null, loading: false, error: '', data: null, key: null, stamp: 0 });

  async function openRow(row) {
    const stamp = ++drawer.stamp;
    const key = rowKeyOf(row);
    const current = () => drawer.open && drawer.stamp === stamp && drawer.key === key;
    const d = detail.value;
    Object.assign(drawer, { open: true, row, key, loading: !!d?.load, error: '', data: null });
    if (!d?.load) return;
    try {
      const data = await d.load(row, ctx());
      if (!current()) return;
      drawer.data = data;
      // 写后该行可能已经离开当前筛选范围。用最新的链路事实更新行级按钮。
      if (data?.chain) drawer.row = { ...row, chain: data.chain };
    } catch (e) {
      if (current()) drawer.error = friendlyError(e);
    } finally {
      if (current()) drawer.loading = false;
    }
  }

  function refreshDrawer() {
    if (!drawer.open || drawer.key == null) return;
    const key = String(drawer.key);
    const fresh = rows.value.find(row => String(rowKeyOf(row)) === key);
    return openRow(fresh || drawer.row);
  }
  function focusRow(row) {
    if (drawer.open) return openRow(row);
  }
  function closeDrawer() {
    Object.assign(drawer, { open: false, row: null, key: null, loading: false, data: null, error: '' });
  }
  return { drawer, openRow, refreshDrawer, focusRow, closeDrawer };
}
