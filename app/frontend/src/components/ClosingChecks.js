// 月结检查（2026-12-22 重构）：单项目 × 月份 × 13 项检查网格（合并原「月结检查清单」「账簿 × 期间」「结转检查」）
//   点击格子 → 右侧抽屉拉真实明细（NCC 体检项按 阻断/提醒/提示/已处理 分组；OA 单据按原因分组）。
//   2026-12-22 UI 重做：头部面包屑+标题+状态 + NCC 三级统计条；分区卡片；空态/通过态不再大片留白。
import { computed, reactive, watch, onMounted, onBeforeUnmount } from '../vue.js';
import { api } from '../api/endpoints.js';
import { navigate } from '../router.js';

const yuan = (c) => (c == null ? '--' : (Number(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));
const SEV = { error: ['错误', 'danger'], warn: ['提醒', 'warn'], info: ['提示', 'info'] };
const NCC_GROUPS = [
  { sev: 'error', title: '阻断 · 须先处理', tone: 'danger' },
  { sev: 'warn', title: '提醒 · 需关注', tone: 'warn' },
  { sev: 'info', title: '提示 · 仅参考', tone: 'info' },
];

export default {
  name: 'ClosingChecks',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props) {
    const v = computed(() => props.data || {});
    const periods = computed(() => v.value.periods || []);
    const steps = computed(() => v.value.steps || []);
    const sel = reactive({ period: '', step: null });
    const detail = reactive({ loading: false, error: '', data: null });
    let seq = 0;

    function cellAt(p, key) { return ((v.value.cells || {})[p] || {})[key] || null; }
    function sumAt(p) { return (v.value.summary || {})[p] || null; }
    function metaAt(p) { return (v.value.meta || {})[p] || {}; }
    function isSel(p, s) { return !!(sel.period === p && sel.step && sel.step.key === s.key); }
    function cellState(p, s) { const c = cellAt(p, s.key); if (!c) return 'na'; return c.na ? 'na' : (c.done ? 'done' : 'stuck'); }
    function cellTone(p, s) { const c = cellAt(p, s.key); if (!c) return null; return c.done && c.notes ? 'info' : (c.tone || null); }
    function failWord(c) { return c && c.tone === 'danger' ? '阻断' : '提醒'; }
    function failText(c) { return c ? `${failWord(c)} ${c.stuck}` : ''; }
    function cellTitle(p, s) {
      const c = cellAt(p, s.key); if (!c) return '';
      if (c.na) return `${p} ${s.label}：无当期余额数据`;
      if (c.done) return `${p} ${s.label}：通过${c.notes ? `（提示 ${c.notes} 项）` : ''}`;
      return `${p} ${s.label}：${failText(c)}（红=阻断须处理，橙=提醒须关注）`;
    }
    function sevOf(sv) { return SEV[sv] || [sv || '信息', 'info']; }
    const selCell = computed(() => (sel.period && sel.step ? cellAt(sel.period, sel.step.key) : null));
    const selSummary = computed(() => {
      const c = selCell.value; if (!c) return { text: '', tone: '' };
      if (c.na) return { text: '无数据', tone: '' };
      if (c.done && c.notes) return { text: `通过 · 提示 ${c.notes}`, tone: 'info' };
      if (c.done) return { text: '通过', tone: 'ok' };
      return { text: `${failWord(c)} ${c.stuck}`, tone: c.tone || 'warn' };
    });
    const dKind = computed(() => (detail.data && detail.data.step && detail.data.step.kind) || '');
    const dCell = computed(() => (detail.data && detail.data.cell) || {});
    const dItems = computed(() => (detail.data && detail.data.items) || []);
    const dDocs = computed(() => (detail.data && detail.data.docs) || []);
    const linkText = computed(() => {
      const l = detail.data && detail.data.link;
      if (!l) return '';
      if (l.page === 'closing') return '去月结办理';
      if (l.page === 'oa') return (dCell.value && dCell.value.done) ? '查看 OA 单据' : '去 OA 处理';
      return '查看';
    });

    // NCC：按 阻断 → 提醒 → 提示 → 已处理 分区，空组不显示
    const nccGroups = computed(() => {
      if (dKind.value !== 'ncc') return [];
      const open = dItems.value.filter(it => !it.done);
      const done = dItems.value.filter(it => it.done);
      const out = [];
      for (const g of NCC_GROUPS) {
        const arr = open.filter(it => (it.severity || 'info') === g.sev);
        if (arr.length) out.push({ key: g.sev, title: g.title, tone: g.tone, items: arr });
      }
      if (done.length) out.push({ key: 'done', title: '已处理', tone: 'ok', items: done });
      return out;
    });
    // OA：按卡住原因分组，附单数与金额合计
    const oaGroups = computed(() => {
      if (dKind.value !== 'oa') return [];
      const map = new Map();
      for (const d of dDocs.value) {
        const k = d.reason || '其他原因';
        if (!map.has(k)) map.set(k, { key: k, title: k, docs: [], cents: 0 });
        const g = map.get(k);
        g.docs.push(d);
        g.cents += Number(d.amountCents) || 0;
      }
      return [...map.values()].sort((a, b) => b.docs.length - a.docs.length);
    });
    const hasListNote = (it) => !!(it && Array.isArray(it.list) && it.list.some(x => x && x.note));

    async function pick(p, s) {
      sel.period = p; sel.step = s;
      const my = ++seq;
      detail.loading = true; detail.error = ''; detail.data = null;
      try {
        const book = (v.value && v.value.book) || (props.ctx && props.ctx.book) || 'proj_a';
        const r = await api.v3.closingGridCell(book, p, s.key);
        if (my !== seq) return;
        detail.data = r;
      } catch (e) {
        if (my !== seq) return;
        detail.error = (e && e.message) || String(e);
      } finally {
        if (my === seq) detail.loading = false;
      }
    }
    function close() { seq++; sel.period = ''; sel.step = null; detail.loading = false; detail.error = ''; detail.data = null; }
    function go(link) {
      if (!link || !link.page) return;
      const l = link; close();
      navigate(l.page, l.query || {});
    }
    function onKey(e) { if (e && e.key === 'Escape' && sel.step) close(); }
    onMounted(() => window.addEventListener('keydown', onKey));
    onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
    watch(() => props.data, () => { close(); });

    return {
      v, periods, steps, sel, detail, cellAt, sumAt, metaAt, isSel, cellState, cellTone, cellTitle, failText,
      sevOf, selSummary, linkText, dKind, dCell, dItems, dDocs, nccGroups, oaGroups, hasListNote, pick, close, go, yuan,
    };
  },
  template: `<div class="wb-checkgrid" data-view="closing-checks">
    <div class="wb-cklegend">
      <span class="wb-cklegend__item" data-tone="ok"><i class="wb-cklegend__dot"></i>通过</span>
      <span class="wb-cklegend__item" data-tone="danger"><i class="wb-cklegend__dot"></i>阻断</span>
      <span class="wb-cklegend__item" data-tone="warn"><i class="wb-cklegend__dot"></i>提醒</span>
      <span class="wb-cklegend__item" data-tone="info"><i class="wb-cklegend__dot"></i>提示</span>
      <span class="wb-cklegend__item" data-tone="muted"><i class="wb-cklegend__dot"></i>无当期余额</span>
    </div>
    <!-- 2026-12-23 转置：行=月份（左列），列=13 项检查（表头短标签，悬停看全称） -->
    <div class="wb-checklist">
      <table class="wb-table wb-table--checklist">
        <thead>
          <tr>
            <th class="wb-ckth__corner">月份</th>
            <th v-for="s in steps" :key="s.key" :title="s.label + (s.kind === 'ncc' ? ' · NCC 账务体检' : ' · OA 单据')">
              <div class="wb-ckth__step">{{ s.short || s.label }}</div>
            </th>
            <th class="wb-ckth__sum">月度体检</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in periods" :key="p" :data-historical="metaAt(p).historical ? '1' : null">
            <th scope="row">
              <div class="wb-ckth__period">{{ p }}</div>
              <div v-if="metaAt(p).historical" class="wb-ckth__sub">{{ metaAt(p).advisory ? '历史已审核 · 仅提示' : '历史已结转' }}</div>
            </th>
            <td v-for="s in steps" :key="s.key" :data-state="cellState(p, s)" :data-tone="cellTone(p, s)" :data-active="isSel(p, s) ? '1' : null">
              <button type="button" class="wb-check-cell" :title="cellTitle(p, s)" @click="pick(p, s)">
                <template v-if="cellAt(p, s.key)">
                  <span v-if="cellAt(p, s.key).na" class="wb-check-na">—</span>
                  <template v-else-if="cellAt(p, s.key).done">
                    <span class="wb-check-ok">✓</span>
                    <span v-if="cellAt(p, s.key).notes" class="wb-check-note">提示 {{ cellAt(p, s.key).notes }}</span>
                  </template>
                  <span v-else class="wb-check-stuck">{{ failText(cellAt(p, s.key)) }}</span>
                </template>
                <span v-else class="wb-check-na">—</span>
              </button>
            </td>
            <td class="wb-check-sumtd">
              <div v-if="sumAt(p)" class="wb-check-sumcell">
                <span class="wb-check-prog">{{ sumAt(p).doneSteps }}/{{ sumAt(p).totalSteps }} 通过</span>
                <span class="wb-check-tally">
                  <span v-if="sumAt(p).error" data-tone="danger">阻断 {{ sumAt(p).error }}</span>
                  <span v-if="sumAt(p).warn" data-tone="warn">提醒 {{ sumAt(p).warn }}</span>
                  <span v-if="sumAt(p).info" data-tone="info">提示 {{ sumAt(p).info }}</span>
                  <span v-if="!sumAt(p).error && !sumAt(p).warn && !sumAt(p).info" data-tone="muted">无问题</span>
                </span>
              </div>
              <span v-else class="wb-check-na">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="sel.step" class="wb-ckd__mask" role="dialog" aria-modal="true" @click.self="close">
      <aside class="wb-ckd" data-view="closing-check-detail">
        <header class="wb-ckd__head">
          <div class="wb-ckd__crumb">{{ sel.period }}<span class="wb-ckd__sep">·</span>{{ sel.step.kind === 'ncc' ? 'NCC 账务体检' : 'OA 单据检查' }}</div>
          <div class="wb-ckd__titlerow">
            <h4 class="wb-ckd__title">{{ sel.step.label }}</h4>
            <span class="wb-badge" :data-tone="selSummary.tone || null">{{ selSummary.text }}</span>
          </div>
          <button type="button" class="wb-ckd__close" title="关闭（Esc）" @click="close">×</button>
          <div v-if="sel.step.kind === 'ncc' && detail.data" class="wb-ckd__stats">
            <div class="wb-ckd__stat" data-tone="danger" :data-zero="dCell.error ? null : '1'"><b>{{ dCell.error || 0 }}</b><span>阻断</span></div>
            <div class="wb-ckd__stat" data-tone="warn" :data-zero="dCell.warn ? null : '1'"><b>{{ dCell.warn || 0 }}</b><span>提醒</span></div>
            <div class="wb-ckd__stat" data-tone="info" :data-zero="dCell.info ? null : '1'"><b>{{ dCell.info || 0 }}</b><span>提示</span></div>
          </div>
        </header>

        <div class="wb-ckd__body">
          <p v-if="detail.loading" class="wb-ckd__state">正在读取明细…</p>
          <p v-else-if="detail.error" class="wb-ckd__state" data-tone="danger">{{ detail.error }}</p>
          <template v-else-if="detail.data">
            <p v-if="detail.data.advisory" class="wb-ckd__advisory" data-tone="info">{{ detail.data.advisoryNote || '历史月份已审核：仅提示，不阻断' }}</p>
            <!-- NCC 账务体检 -->
            <template v-if="dKind === 'ncc'">
              <div v-if="!dItems.length" class="wb-ckd__empty" data-tone="ok">
                <div class="wb-ckd__emptyicon">✓</div>
                <div class="wb-ckd__emptytitle">本月通过</div>
              </div>
              <template v-else>
                <section v-for="g in nccGroups" :key="g.key" class="wb-ckd__group" :data-tone="g.tone">
                  <div class="wb-ckd__grouphead">
                    <i class="wb-ckd__groupdot"></i>
                    <span class="wb-ckd__groupname">{{ g.title }}</span>
                    <span class="wb-ckd__groupn">{{ g.items.length }}</span>
                  </div>
                  <article v-for="it in g.items" :key="it.key" class="wb-ckd__item">
                    <div class="wb-ckd__itemhead">
                      <span class="wb-ckd__itemtitle">{{ it.title }}</span>
                      <span v-if="it.advisory" class="wb-badge" data-tone="info">历史已审核 · 仅提示</span>
                      <span v-if="it.done" class="wb-badge" data-tone="ok">已处理</span>
                      <span v-if="it.amountCents != null" class="wb-ckd__amt">{{ yuan(it.amountCents) }}</span>
                    </div>
                    <p v-if="it.advisoryNote" class="wb-ckd__detail">{{ it.advisoryNote }}</p>
                    <p class="wb-ckd__detail">{{ it.detail }}</p>
                    <table v-if="it.list && it.list.length" class="wb-ckd__tbl">
                      <thead>
                        <tr>
                          <th>科目</th><th>名称</th><th data-align="right">余额</th>
                          <th v-if="hasListNote(it)">说明</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="(x, i) in it.list" :key="i">
                          <td class="wb-ckd__code">{{ x.code }}</td>
                          <td>{{ x.name }}</td>
                          <td data-align="right" class="wb-ckd__num">{{ yuan(x.bal) }}</td>
                          <td v-if="hasListNote(it)"><span class="wb-cell-sub">{{ x.note || '' }}</span></td>
                        </tr>
                      </tbody>
                    </table>
                    <div v-if="it.hint" class="wb-ckd__hint"><span class="wb-ckd__hinttag">建议</span>{{ it.hint }}</div>
                    <div v-if="it.done" class="wb-ckd__handled">{{ it.stateNote ? '处理备注：' + it.stateNote : '已标记处理' }}</div>
                  </article>
                </section>
              </template>
            </template>

            <!-- OA 单据检查 -->
            <template v-else>
              <div v-if="!dDocs.length" class="wb-ckd__empty" data-tone="ok">
                <div class="wb-ckd__emptyicon">✓</div>
                <div class="wb-ckd__emptytitle">本期无阻断或提醒单据</div>
                <div class="wb-ckd__emptysub">本期范围内共 {{ detail.data.docTotal }} 单。</div>
              </div>
              <template v-else>
                <section v-for="g in oaGroups" :key="g.key" class="wb-ckd__group" :data-tone="detail.data.advisory ? 'info' : 'warn'">
                  <div class="wb-ckd__grouphead">
                    <i class="wb-ckd__groupdot"></i>
                    <span class="wb-ckd__groupname">{{ g.title }}</span>
                    <span class="wb-ckd__groupn">{{ g.docs.length }} 单</span>
                    <span class="wb-ckd__groupsum">{{ yuan(g.cents) }}</span>
                  </div>
                  <div class="wb-ckd__doclist">
                    <div v-for="d in g.docs" :key="d.oaId" class="wb-ckd__doc">
                      <div class="wb-ckd__docmain">
                        <span class="wb-ckd__docno">{{ d.docNo }}</span>
                        <span class="wb-ckd__doctitle">{{ d.title }}</span>
                      </div>
                      <div class="wb-ckd__docmeta">
                        <span>{{ d.month }}</span>
                        <span class="wb-ckd__docstatus">{{ d.status }}</span>
                      </div>
                      <span class="wb-ckd__amt">{{ yuan(d.amountCents) }}</span>
                    </div>
                  </div>
                </section>
                <p class="wb-ckd__footnote">本期范围内共 {{ detail.data.docTotal }} 单。</p>
              </template>
            </template>
          </template>
        </div>

        <footer class="wb-ckd__foot">
          <button type="button" class="wb-btn" @click="close">关闭</button>
          <button v-if="detail.data && detail.data.link" type="button" class="wb-btn" data-variant="primary" @click="go(detail.data.link)">{{ linkText }}</button>
        </footer>
      </aside>
    </div>
  </div>`,
};
