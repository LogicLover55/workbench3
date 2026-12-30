import { ref, computed, watch } from '../vue.js';
import { sortRows, nextSort, loadColState, saveColState, clearColState, toggleHidden } from './table.js';

/** 列显隐按表保存。切换子视图时即使列键相同，也需要重新读取并同步清除排序。 */
export function useTableColumns(props, storage, emit) {
  const sortKey = ref(null);
  const sortDir = ref(null);
  const cfgOpen = ref(false);
  const readHidden = () => loadColState(storage, props.tableId, props.columns).hidden;
  const hidden = ref(readHidden());
  const visCols = computed(() => props.columns.filter(c => !hidden.value.includes(c.key)));
  const fixedCols = computed(() => props.columns.some(c => !!c.cls));
  watch([() => props.tableId, () => props.columns.map(c => c.key).join('|')], ([id], [previous]) => {
    hidden.value = readHidden();
    if (id !== previous) {
      sortKey.value = null;
      sortDir.value = null;
      cfgOpen.value = false;
    }
  });
  function toggleCol(key) {
    hidden.value = toggleHidden(hidden.value, key, props.columns.map(c => c.key));
    saveColState(storage, props.tableId, { hidden: hidden.value });
  }
  function resetCols() {
    clearColState(storage, props.tableId);
    hidden.value = loadColState(null, '', props.columns).hidden;
  }

  const valueOf = (row, c) => c.get ? c.get(row) : row[c.key];
  const sorted = computed(() => {
    const c = props.columns.find(x => x.key === sortKey.value);
    if (!c || props.serverSort) return props.rows.slice();
    return sortRows(props.rows, r => c.sortValue ? c.sortValue(r) : valueOf(r, c), sortDir.value);
  });
  function toggleSort(key) {
    const n = nextSort(sortKey.value, sortDir.value, key);
    sortKey.value = n.key;
    sortDir.value = n.dir;
    if (props.serverSort) {
      const c = props.columns.find(x => x.key === key);
      emit('sort', { key, fields: c?.fields || [key], dir: n.dir });
    }
  }
  const sortable = c => c.sort !== false && (!props.serverSort || (Array.isArray(c.fields) && c.fields.length > 0));
  const ariaSort = c => sortKey.value === c.key ? (sortDir.value === 'asc' ? 'ascending' : 'descending') : 'none';

  return { sortKey, sortDir, hidden, cfgOpen, visCols, fixedCols, toggleCol, resetCols, valueOf, sorted, toggleSort, sortable, ariaSort };
}
