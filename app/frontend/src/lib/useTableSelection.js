import { computed, ref, watch } from '../vue.js';
import { toggleAllKeys, toggleKey } from './table.js';

// 保留选择时检查全部行；表头全选只作用于当前已显示的行。
export function useTableSelection(props, sorted, keyList, shown, emit) {
  const selected = ref([]);
  const checked = computed(() => new Set(selected.value));
  const rowOk = row => !props.rowSelectable || !!props.rowSelectable(row);
  const eligible = computed(() => props.selectable
    ? sorted.value.map((row, i) => rowOk(row) ? keyList.value[i] : null)
    : []);
  const isSel = i => checked.value.has(eligible.value[i]);
  const selectedRows = computed(() => sorted.value.filter((row, i) => isSel(i)));
  const visible = computed(() => eligible.value.slice(0, shown.value.length).filter(k => k != null));
  const allChecked = computed(() => visible.value.length > 0 && visible.value.every(k => checked.value.has(k)));
  const someChecked = computed(() => !allChecked.value && visible.value.some(k => checked.value.has(k)));

  // 父组件收到 selection 后可能重新包装表格数组。仅当行对象或顺序变化时重新通知。
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  let lastRows = [];
  function update(keys) {
    if (!same(keys, selected.value)) selected.value = keys;
    const rows = selectedRows.value;
    if (same(rows, lastRows)) return;
    lastRows = rows;
    emit('selection', rows);
  }
  watch([eligible, () => props.tableId], ([keys, id], [, previousId]) => {
    if (!selected.value.length) return;
    const allowed = new Set(keys);
    update(id === previousId ? selected.value.filter(k => allowed.has(k)) : []);
  });
  function toggleSel(i) {
    const key = eligible.value[i];
    if (key != null) update(toggleKey(selected.value, key));
  }
  const toggleAll = () => update(toggleAllKeys(selected.value, visible.value));
  const clearSel = () => update([]);
  return { selected, selectedRows, allChecked, someChecked, toggleSel, toggleAll, clearSel, isSel, rowOk };
}
