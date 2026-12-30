/**
 * 原始单据查看浮窗（2026-12-03 P9 §3）
 * 后端 GET /api/transfer/source 返回两种形态：
 *   { type:'pdf', url, name }   —— 工资单 PDF（GZ / GZ-LABOR），embed 内嵌
 *   { type:'table', docNo, tables } —— OA 原表缓存（oa_doc_rows/<单号>.json）
 * oa_doc_rows 的 tables 有两种历史形态：[行,行,…]（行=字符串数组，键值交替）或
 * [[行,行,…]]（表格的数组）。归一化成「表格的数组」再渲染，否则一行会被拆成一格一行竖排。
 * 位置固定居中（项目约束组件内不允许内联 style / :style，拖动定位做不了），内容限高滚动。
 */
import { computed } from '../vue.js';

export default {
  name: 'SourceViewer',
  props: {
    win: { type: Object, required: true },   // { open, loading, title, type, docNo, name, tables, url, error }
  },
  emits: ['close'],
  setup(props) {
    /** 归一化：[行,行,…] → [[行,行,…]]；行内非数组的单元格按单格一行处理 */
    const grid = computed(() => {
      const t = props.win.tables || [];
      if (t.length && Array.isArray(t[0]) && (t[0].length === 0 || !Array.isArray(t[0][0]))) return [t];
      return t;
    });
    return { grid };
  },
  template: `
  <div v-if="win.open" class="wb-src" role="dialog" aria-modal="true" :aria-label="win.title || '原始单据'">
    <div class="wb-src__mask" @click="$emit('close')"></div>
    <div class="wb-src__card">
      <div class="wb-src__head">
        <div class="wb-src__title">{{ win.type === 'pdf' ? '工资单 PDF' : '原始单据表' }} · {{ win.title }}</div>
        <button type="button" class="wb-src__x" aria-label="关闭原表" @click="$emit('close')">×</button>
      </div>
      <div class="wb-src__body">
        <p v-if="win.loading" class="wb-src__empty">读取中…</p>
        <p v-else-if="win.error" class="wb-confirm__err">{{ win.error }}</p>
        <embed v-else-if="win.type === 'pdf'" class="wb-src__embed" type="application/pdf" :src="win.url" :title="win.name || '工资单'">
        <template v-else>
          <template v-for="(t, i) in grid" :key="i">
            <div v-if="!Array.isArray(t)" class="wb-src__caption">{{ t }}</div>
            <table v-else class="wb-src__table"><tbody>
              <tr v-for="(r, j) in t.slice(0, 300)" :key="j">
                <template v-if="Array.isArray(r)"><td v-for="(c, k) in r" :key="k">{{ c == null ? '' : c }}</td></template>
                <td v-else>{{ r == null ? '' : r }}</td>
              </tr>
            </tbody></table>
            <div v-if="i < grid.length - 1" class="wb-src__sep"></div>
          </template>
          <p v-if="!grid.length" class="wb-src__empty">原表为空</p>
        </template>
      </div>
    </div>
  </div>
  `,
};
