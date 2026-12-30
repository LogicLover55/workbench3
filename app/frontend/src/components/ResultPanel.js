// 通用结果面板（2026-12-03 第 2 批）：用于"动作有结果要看"的写/只读操作。
//   预检（凭证草稿推演）、打印票面（PDF 路径与逐票结果）、按票号查易税（字段并排）都不是
//   二元成功/失败，toast 说不清，统一在这里展示。
//   纯展示组件：不请求、不写库；数据由调用方传入。
import { computed } from '../vue.js';
import { app } from '../stores/app.js';
import { navigate } from '../router.js';

const str = v => (v == null || v === '' ? '--' : String(v));

export default {
  name: 'ResultPanel',
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: '' },
    note: { type: String, default: '' },
    data: { type: Object, default: null },
    error: { type: String, default: '' },
    loading: { type: Boolean, default: false },
    /** 2026-12-21 F3：结果页下一步跳转 [{label,target,query}] */
    next: { type: Array, default: () => [] },
  },
  emits: ['close'],
  setup(props, { emit }) {
    /** 字段表区块：data.fields 或 data.rows[i].fields（易税查询按票分行） */
    const blocks = computed(() => {
      const d = props.data; if (!d) return [];
      const out = [];
      if (Array.isArray(d.fields) && d.fields.length) out.push({ title: d.label || '字段', fields: d.fields });
      if (Array.isArray(d.rows)) {
        d.rows.forEach((r, i) => {
          if (r && Array.isArray(r.fields) && r.fields.length) out.push({ title: `第 ${i + 1} 条${r.invNo ? '（' + r.invNo + '）' : ''}`, fields: r.fields });
        });
      }
      return out;
    });
    /** 预检返回 items（每单一条：标题/是否可生成/阻断原因）→ 列表展示，比裸 JSON 好读 */
    const listItems = computed(() => {
      const d = props.data; if (!d || !Array.isArray(d.items)) return [];
      const ui = (app.labels && app.labels.ui) || {};
      return d.items.map(it => {
        const ok = it.ready === true;
        return {
          ok,
          // 2026-12-14：允许动作自带状态词（重拉本月 = 已重写 / 有差异 / 失败），
          //   不传就退回原来的「可生成 / 阻断」，其它调用方行为不变。
          state: it.stateText || (ok ? '可生成' : (ui.blockedLabel || '阻断')),
          title: it.title || it.docNo || '',
          code: it.docNo || '',
          summary: it.summary ? String(it.summary) : '',
          // 改前 / 改后逐行对比（重拉本月用）：kind = changed / added / removed
          changes: (Array.isArray(it.changes) ? it.changes : []).map(c => ({
            kind: c && c.kind === 'added' ? 'added' : (c && c.kind === 'removed' ? 'removed' : 'changed'),
            // 方向/科目/金额都没动、只有辅助核算变了（后端 auxOnly）→ 类型列单独标，不然看不出差在哪
            aux: !!(c && c.auxOnly),
            before: (c && c.before) || '',
            after: (c && c.after) || '',
          })),
          blockers: (Array.isArray(it.blockers) ? it.blockers : []).map(b => (b && (b.message || b.code)) || str(b)).filter(Boolean),
          warns: (Array.isArray(it.warnings) ? it.warnings : []).map(w => (w && (w.message || w.code)) || str(w)).filter(Boolean),
        };
      });
    });
    const kindText = (k, aux) => (k === 'added' ? '新增行' : (k === 'removed' ? '作废行' : (aux ? '辅助变动' : '改动行')));
    /** 其余字段（去掉已用表格展示的 fields/rows）以 JSON 折开展示 */
    const rest = computed(() => {
      const d = props.data; if (!d) return null;
      const o = {};
      for (const k of Object.keys(d)) if (k !== 'fields' && k !== 'rows' && k !== 'items' && k !== 'warnings') o[k] = d[k];
      return Object.keys(o).length ? o : null;
    });
    /** 摘要行：兼容几类常见返回（结果提示 / 打印产物 / 阻断原因） */
    const notes = computed(() => {
      const d = props.data; if (!d) return [];
      const out = [];
      if (typeof d.message === 'string' && d.message) out.push(d.message);
      if (typeof d.note === 'string' && d.note) out.push(d.note);
      const r = d.result;
      if (r && typeof r === 'object') {
        if (r.outPath) out.push(`已生成文件：${r.outPath}`);
        if (Number(r.pageCount) > 0) out.push(`页数 ${r.pageCount}${r.sizeBytes ? `，${Math.max(1, Math.round(Number(r.sizeBytes) / 1024))} 千字节` : ''}`);
        if (Number(r.ok) > 0) out.push(`生成成功 ${r.ok} 张`);
        if (Number(r.failCount) > 0) out.push(`未生成 ${r.failCount} 张：${(r.fail || []).join('、') || '（无票面文件或已认证）'}`);
      }
      if (Array.isArray(d.blockers)) out.push(...d.blockers.map(str).filter(x => x !== '--'));
      return out;
    });
    /** 顶部警示（黄）：如重新回写放行了"易税指向另一张凭证"的人工确认，必须留痕给人看见 */
    const warnList = computed(() => {
      const d = props.data; if (!d || !Array.isArray(d.warnings)) return [];
      return d.warnings.map(w => (w && (w.message || w.code)) || str(w)).filter(Boolean);
    });
    const pretty = v => JSON.stringify(v, null, 2);
    const ui = computed(() => (app.labels && app.labels.ui) || {});
    function go(n) { emit('close'); if (n && n.target) navigate(n.target, n.query || {}); }
    return { blocks, rest, notes, warnList, listItems, kindText, pretty, str, ui, go };
  },
  template: `<div v-if="open" class="wb-confirm wb-dry" role="dialog" aria-modal="true" :aria-label="title" @keydown.esc="$emit('close')">
    <div class="wb-confirm__box wb-dry__box">
      <header class="wb-dry__head">
        <h3 class="wb-confirm__title">{{ title }}</h3>
        <div class="wb-dry__headacts">
          <button v-for="(n, i) in next" :key="'x' + i" type="button" class="wb-btn" @click="go(n)">{{ n.label }}</button>
          <button type="button" class="wb-btn" @click="$emit('close')">关闭</button>
        </div>
      </header>
      <p v-if="note" class="wb-page__note">{{ note }}</p>
      <p v-if="loading" class="wb-page__note">正在取结果…</p>
      <p v-else-if="error" class="wb-dry__err">{{ error }}</p>
      <template v-else-if="data">
        <ul v-if="notes.length" class="wb-dry__blockers"><li v-for="(n, i) in notes" :key="'n' + i">{{ n }}</li></ul>
        <ul v-if="warnList.length" class="wb-dry__warns"><li v-for="(w, i) in warnList" :key="'w' + i">{{ w }}</li></ul>
        <ol v-if="listItems.length" class="wb-dry__list">
          <li v-for="(it, i) in listItems" :key="'i' + i" class="wb-dry__item" :data-state="it.ok ? 'ready' : 'blocked'">
            <div class="wb-dry__row">
              <span class="wb-dry__state" :data-state="it.ok ? 'ready' : 'blocked'">{{ it.state }}</span>
              <span class="wb-dry__label">{{ it.title }}</span>
              <span v-if="it.code" class="wb-dry__act">{{ it.code }}</span>
            </div>
            <p v-if="it.summary" class="wb-dry__summary">{{ it.summary }}</p>
            <table v-if="it.changes.length" class="wb-dry__diff">
              <thead><tr><th>类型</th><th>改前（本地）</th><th>改后（NCC 现值）</th></tr></thead>
              <tbody>
                <tr v-for="(c, j) in it.changes" :key="'c' + j" :data-kind="c.kind">
                  <td>{{ kindText(c.kind, c.aux) }}</td>
                  <td>{{ c.before || '--' }}</td>
                  <td>{{ c.after || '--' }}</td>
                </tr>
              </tbody>
            </table>
            <ul v-if="it.blockers.length" class="wb-dry__blockers"><li v-for="(b, j) in it.blockers" :key="'b' + j">{{ b }}</li></ul>
            <ul v-if="it.warns.length" class="wb-dry__blockers"><li v-for="(w, j) in it.warns" :key="'w' + j">{{ w }}</li></ul>
          </li>
        </ol>
        <section v-for="(b, i) in blocks" :key="'b' + i" class="wb-detail__sec">
          <p class="wb-sec">{{ b.title }}</p>
          <table class="wb-table">
            <thead><tr><th>字段</th><th>值</th></tr></thead>
            <tbody><tr v-for="(f, j) in b.fields" :key="j"><td>{{ f.label }}</td><td>{{ str(f.text) }}</td></tr></tbody>
          </table>
        </section>
        <details v-if="rest" class="wb-detail__sec">
          <summary class="wb-sec">完整返回</summary>
          <pre class="wb-dry__code">{{ pretty(rest) }}</pre>
        </details>
      </template>
    </div>
  </div>`,
};
