// 序时账查询页（2026-12-20 阶段 2 · §3.8）——挂在 NCC 凭证模块「序时账」页签（tab.component）
// 五个条件（期间 / 科目（编码前缀或名称关键字）/ 摘要（空格 AND、-词 排除）/ 辅助核算 / 金额）全部 AND，
// 结果带合计行、分页、排序白名单；点行看整张凭证；可导出 Excel；右上「刷新序时账」按当前账簿+期间重拉。
import { reactive, ref, computed, watch, onMounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, writeInfo, toast, notify } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';
import { yuan } from '../lib/format.js';
import { buildXls, downloadText } from '../lib/xls.js';
import FixHint from './FixHint.js';

const pad = n => String(n).padStart(2, '0');
const curPeriod = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const prevPeriod = () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const toCents = s => { const t = String(s == null ? '' : s).replace(/[,，\s]/g, ''); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? Math.round(n * 100) : null; };

export default {
  name: 'SeqLedger',
  components: { FixHint },
  props: { data: { default: null }, ctx: { type: Object, default: () => ({}) } },
  setup(props) {
    const book = computed(() => (props.ctx && props.ctx.book) || app.book || '');
    const bookLabel = computed(() => { const p = app.projects.find(x => x.key === book.value); return p ? p.label : book.value; });
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint || '');

    const f = reactive({ period: curPeriod(), subject: '', summary: '', aux: '', amount: '', amountOp: '=', amountSide: 'either', amountTo: '', posted: '' });
    const res = ref(null);
    const summary = ref(null);
    const loading = ref(false);
    const refreshing = ref(false);
    const err = ref('');
    const errCode = ref('');
    const page = ref(1);
    const pageSize = ref(50);
    const sort = ref('id');
    const dir = ref('asc');
    const drawer = ref(null); // { voucherPk, voucherNo, rows, loading }

    const periods = computed(() => {
      const s = summary.value;
      const list = (s && Array.isArray(s.periods)) ? s.periods.slice() : [];
      const cur = curPeriod();
      if (!list.includes(cur)) list.push(cur);
      return list.sort().reverse();
    });
    const reconcile = computed(() => (summary.value && summary.value.reconcile) || null);

    function params(extra) {
      const p = { book: book.value, page: page.value, pageSize: pageSize.value, sort: sort.value, dir: dir.value };
      if (f.period) p.period = f.period;
      if (f.subject.trim()) p.subject = f.subject.trim();
      if (f.summary.trim()) p.summary = f.summary.trim();
      if (f.aux.trim()) p.aux = f.aux.trim();
      const amt = toCents(f.amount);
      if (amt != null) { p.amount = amt; p.amount_op = f.amountOp; p.amount_side = f.amountSide; const to = toCents(f.amountTo); if (f.amountOp === 'between' && to != null) p.amount_to = to; }
      if (f.posted === '0' || f.posted === '1') p.posted = f.posted;
      if (f.posted === 'unknown') p.posted = 'null';
      if (f.red) p.red = '1';
      if (f.summaryEmpty) p.summary_empty = '1';
      return Object.assign(p, extra || {});
    }

    async function load(keepDrawer) {
      if (!book.value) return;
      loading.value = true; err.value = ''; errCode.value = '';
      if (!keepDrawer) drawer.value = null;
      try {
        res.value = await api.seq.lines(params());
      } catch (e) {
        err.value = (e && e.message) || '查询失败';
        errCode.value = (e && e.code) || '';
        res.value = null;
      } finally { loading.value = false; }
    }
    async function loadSummary() {
      if (!book.value) return;
      try { summary.value = await api.seq.summary(book.value); } catch (e) { summary.value = null; }
    }
    function search() { page.value = 1; load(); }
    function reset() {
      Object.assign(f, { period: curPeriod(), subject: '', summary: '', aux: '', amount: '', amountOp: '=', amountSide: 'either', amountTo: '', posted: '', red: false, summaryEmpty: false });
      page.value = 1; load();
    }
    function chip(kind) {
      if (kind === 'cur') { f.period = curPeriod(); }
      else if (kind === 'prev') { f.period = prevPeriod(); }
      else if (kind === 'posted') { f.posted = f.posted === '1' ? '' : '1'; }
      else if (kind === 'unposted') { f.posted = f.posted === '0' ? '' : '0'; }
      else if (kind === 'red') { f.red = !f.red; }
      else if (kind === 'nosum') { f.summaryEmpty = !f.summaryEmpty; }
      else if (kind === 'noaux') { f.aux = f.aux === '__none__' ? '' : '__none__'; }
      search();
    }
    function goPage(n) { const total = res.value ? res.value.pages : 1; page.value = Math.min(Math.max(1, n), Math.max(1, total)); load(); }
    function setSize(e) { const v = Number(e.target.value) || 50; pageSize.value = v; page.value = 1; load(); }
    function sortBy(key) {
      if (sort.value === key) dir.value = dir.value === 'asc' ? 'desc' : 'asc';
      else { sort.value = key; dir.value = 'asc'; }
      page.value = 1; load();
    }
    function sortMark(key) { return sort.value === key ? (dir.value === 'asc' ? ' ↑' : ' ↓') : ''; }

    async function openVoucher(r) {
      if (!r || !r.voucherPk) return;
      drawer.value = { voucherPk: r.voucherPk, voucherNo: r.voucherNo || '', period: r.period, rows: [], loading: true };
      try {
        const d = await api.seq.lines({ book: book.value, period: r.period, voucher_pk: r.voucherPk, pageSize: 500, sort: 'line_no', dir: 'asc' });
        if (drawer.value && drawer.value.voucherPk === r.voucherPk) drawer.value = { ...drawer.value, rows: (d && d.rows) || [], totals: d && d.totals, loading: false };
      } catch (e) {
        if (drawer.value) drawer.value = { ...drawer.value, loading: false, error: (e && e.message) || '加载失败' };
      }
    }
    function closeDrawer() { drawer.value = null; }

    async function exportXls() {
      try {
        const d = await api.seq.lines(params({ page: 1, pageSize: 5000, sort: 'id', dir: 'asc' }));
        const rows = (d && d.rows) || [];
        if (!rows.length) { toast('当前条件没有可导出的分录', 'warn'); return; }
        const cols = [
          { key: 'period', label: '期间' }, { key: 'bizDate', label: '业务日期' }, { key: 'voucherNo', label: '凭证号' },
          { key: 'subjectCode', label: '科目编码' }, { key: 'subjectName', label: '科目名称' }, { key: 'summary', label: '摘要' },
          { key: 'debitCents', label: '借方', money: true }, { key: 'creditCents', label: '贷方', money: true },
          { key: 'auxText', label: '辅助核算' }, { key: 'postedText', label: '记账状态' },
        ];
        const mapped = rows.map(r => ({ ...r, postedText: r.posted === 1 ? '已过账' : (r.posted === 0 ? '未过账' : '未知') }));
        const name = '序时账_' + bookLabel.value + '_' + (f.period || '全部') + '.xls';
        downloadText(name, buildXls('序时账', cols, mapped));
        toast(`已导出 ${rows.length} 行` + (d.total > rows.length ? `（共 ${d.total} 行，只导出前 ${rows.length} 行，请缩小条件）` : ''), d.total > rows.length ? 'warn' : 'ok');
      } catch (e) { toast((e && e.message) || '导出失败', 'warn'); }
    }

    async function refreshSeq() {
      if (refreshing.value) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      refreshing.value = true;
      try {
        const r = await api.seq.refresh({ books: [book.value], period: f.period || curPeriod() });
        const item = r && r.results && r.results[0];
        if (r && r.ok && item && item.ok) {
          const p0 = (item.periods || [])[0] || {};
          notify(`已刷新 ${bookLabel.value} ${f.period || curPeriod()}：${p0.rows || 0} 行 / ${p0.vouchers || 0} 张凭证`, 'ok');
        } else {
          notify('刷新未成功：' + ((item && item.error) || (r && r.failed && r.failed[0]) || '请检查内网与 NCC 会话'), 'warn');
        }
        await loadSummary();
        await load();
      } catch (e) {
        toast((e && e.message) || '刷新失败', 'warn');
      } finally { refreshing.value = false; }
    }

    watch(() => book.value, () => { page.value = 1; loadSummary(); load(); });
    watch(() => props.ctx && props.ctx.book, (v, o) => { if (v && v !== o) { page.value = 1; loadSummary(); load(); } });
    onMounted(() => { loadSummary(); load(); });

    const totalsText = computed(() => {
      const t = res.value && res.value.totals;
      if (!t) return '';
      return `借方合计 ${yuan(t.debitCents)}　贷方合计 ${yuan(t.creditCents)}　差额 ${yuan(t.diffCents)}　共 ${t.rows} 行 / ${t.vouchers} 张凭证`;
    });
    const pageText = computed(() => {
      const r = res.value;
      if (!r) return '';
      return `第 ${r.page} / ${Math.max(1, r.pages)} 页`;
    });
    const postedText = v => (v === 1 ? '已过账' : (v === 0 ? '未过账' : '未知'));

    return {
      book, bookLabel, ro, hint, f, res, summary, loading, refreshing, err, errCode, page, pageSize, sort, dir, drawer,
      periods, reconcile, totalsText, pageText, postedText,
      load, search, reset, chip, goPage, setSize, sortBy, sortMark, openVoucher, closeDrawer, exportXls, refreshSeq, yuan,
    };
  },
  template: `<div class="wb-seq" data-seq>
    <div class="wb-seq__bar" role="search" aria-label="序时账查询条件">
      <label class="wb-seq__field"><span>期间</span>
        <select v-model="f.period" @change="search" aria-label="期间">
          <option value="">全部期间</option>
          <option v-for="p in periods" :key="p" :value="p">{{ p }}</option>
        </select>
      </label>
      <label class="wb-seq__field"><span>科目（编码或名称关键字）</span>
        <input v-model="f.subject" type="search" placeholder="如 1002 或 银行" @keyup.enter="search" aria-label="科目">
      </label>
      <label class="wb-seq__field wb-seq__field--wide"><span>摘要（空格分开多个词，-词 排除）</span>
        <input v-model="f.summary" type="search" placeholder="如 工程款 -冲减" @keyup.enter="search" aria-label="摘要">
      </label>
      <label class="wb-seq__field"><span>辅助核算</span>
        <input v-model="f.aux" type="search" placeholder="如 客商：示例电力" @keyup.enter="search" aria-label="辅助核算">
      </label>
      <label class="wb-seq__field"><span>金额（元）</span>
        <span class="wb-seq__amt">
          <select v-model="f.amountOp" aria-label="金额比较">
            <option value="=">等于</option><option value=">=">大于等于</option><option value="<=">小于等于</option><option value="between">区间</option>
          </select>
          <input v-model="f.amount" type="search" inputmode="decimal" placeholder="0.00" @keyup.enter="search" aria-label="金额">
          <input v-if="f.amountOp === 'between'" v-model="f.amountTo" type="search" inputmode="decimal" placeholder="到" @keyup.enter="search" aria-label="金额上限">
        </span>
      </label>
      <label class="wb-seq__field"><span>金额看哪边</span>
        <select v-model="f.amountSide" aria-label="金额方向">
          <option value="either">借方或贷方</option><option value="debit">只看借方</option><option value="credit">只看贷方</option>
        </select>
      </label>
      <div class="wb-seq__acts">
        <button type="button" class="wb-btn" data-variant="primary" :disabled="loading" @click="search">{{ loading ? '查询中…' : '查询' }}</button>
        <button type="button" class="wb-btn" :disabled="loading" @click="reset">清空</button>
        <button type="button" class="wb-btn" :disabled="loading" @click="exportXls">导出 Excel</button>
        <button type="button" class="wb-btn" :disabled="refreshing || ro" :title="ro ? hint : '按当前账簿 + 期间从 NCC 重拉序时账'" @click="refreshSeq">{{ refreshing ? '刷新中…' : '刷新序时账' }}</button>
      </div>
    </div>
    <div class="wb-seq__chips" role="group" aria-label="快捷筛选">
      <span class="wb-chips__label">快捷</span>
      <button type="button" class="wb-chip" @click="chip('cur')">本月</button>
      <button type="button" class="wb-chip" @click="chip('prev')">上月</button>
      <button type="button" class="wb-chip" :aria-pressed="f.posted === '1' ? 'true' : 'false'" @click="chip('posted')">已过账</button>
      <button type="button" class="wb-chip" :aria-pressed="f.posted === '0' ? 'true' : 'false'" @click="chip('unposted')">未过账</button>
      <button type="button" class="wb-chip" :aria-pressed="f.red ? 'true' : 'false'" @click="chip('red')">红字</button>
      <button type="button" class="wb-chip" :aria-pressed="f.summaryEmpty ? 'true' : 'false'" @click="chip('nosum')">无摘要</button>
      <button type="button" class="wb-chip" :aria-pressed="f.aux === '__none__' ? 'true' : 'false'" @click="chip('noaux')">未挂辅助</button>
      <span class="wb-seq__meta">
        <template v-if="res && res.syncedAt">序时账同步于 {{ res.syncedAt }}</template>
        <template v-if="reconcile"> · 勾稽：{{ reconcile.ok ? '对平' : '差 ' + reconcile.diffCount + ' 个科目' }}（{{ reconcile.period }}）</template>
      </span>
    </div>
    <p v-if="err" class="wb-seq__err">{{ err }}</p>
    <FixHint v-if="err && errCode" :code="errCode" />
    <p v-if="res && res.note" class="wb-seq__note">{{ res.note }}</p>
    <div v-if="res" class="wb-seq__sum">
      <span>{{ totalsText }}</span>
      <span v-if="res.pageTotals" class="wb-seq__pagesum">本页：借 {{ yuan(res.pageTotals.debitCents) }}　贷 {{ yuan(res.pageTotals.creditCents) }}（{{ res.pageTotals.rows }} 行）</span>
    </div>
    <div class="wb-seq__wrap">
      <table class="wb-seq__table">
        <thead>
          <tr>
            <th><button type="button" class="wb-seq__sort" @click="sortBy('period')">期间{{ sortMark('period') }}</button></th>
            <th><button type="button" class="wb-seq__sort" @click="sortBy('biz_date')">业务日期{{ sortMark('biz_date') }}</button></th>
            <th><button type="button" class="wb-seq__sort" @click="sortBy('voucher_no')">凭证号{{ sortMark('voucher_no') }}</button></th>
            <th><button type="button" class="wb-seq__sort" @click="sortBy('subject_code')">科目编码{{ sortMark('subject_code') }}</button></th>
            <th>科目名称</th>
            <th>摘要</th>
            <th class="wb-seq__num"><button type="button" class="wb-seq__sort" @click="sortBy('debit_cents')">借方{{ sortMark('debit_cents') }}</button></th>
            <th class="wb-seq__num"><button type="button" class="wb-seq__sort" @click="sortBy('credit_cents')">贷方{{ sortMark('credit_cents') }}</button></th>
            <th>辅助核算</th>
            <th>记账</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in (res ? res.rows : [])" :key="r.id" class="wb-seq__row" @click="openVoucher(r)">
            <td>{{ r.period }}</td>
            <td>{{ String(r.bizDate || '').slice(0, 10) }}</td>
            <td>{{ r.voucherNo || '--' }}</td>
            <td class="wb-seq__mono">{{ r.subjectCode }}</td>
            <td :title="r.subjectName">{{ r.subjectName }}</td>
            <td :title="r.summary">{{ r.summary || '--' }}</td>
            <td class="wb-seq__num" :data-neg="r.debitCents < 0 ? '1' : null">{{ yuan(r.debitCents) }}</td>
            <td class="wb-seq__num" :data-neg="r.creditCents < 0 ? '1' : null">{{ yuan(r.creditCents) }}</td>
            <td :title="r.auxText">{{ r.auxText || '--' }}</td>
            <td>{{ postedText(r.posted) }}</td>
          </tr>
          <tr v-if="res && !res.rows.length && !loading">
            <td colspan="10" class="wb-seq__empty">没有符合条件的分录</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="wb-seq__foot">
      <span>{{ pageText }} · 共 {{ res ? res.total : 0 }} 行</span>
      <span class="wb-seq__pager">
        <button type="button" class="wb-btn" :disabled="!res || res.page <= 1 || loading" @click="goPage(res.page - 1)">上一页</button>
        <button type="button" class="wb-btn" :disabled="!res || res.page >= res.pages || loading" @click="goPage(res.page + 1)">下一页</button>
        <select :value="pageSize" aria-label="每页行数" @change="setSize">
          <option :value="50">每页 50 行</option><option :value="100">每页 100 行</option><option :value="200">每页 200 行</option>
        </select>
      </span>
    </div>

    <div v-if="drawer" class="wb-confirm wb-syncres" role="dialog" aria-modal="true" aria-label="整张凭证" data-dialog="seq-voucher">
      <div class="wb-confirm__box wb-syncres__box">
        <h3 class="wb-confirm__title">凭证 {{ drawer.voucherNo || '' }}（{{ drawer.period }}）</h3>
        <p v-if="drawer.loading" class="wb-syncres__notes">正在加载整张凭证…</p>
        <p v-else-if="drawer.error" class="wb-syncres__errline">{{ drawer.error }}</p>
        <template v-else>
          <p class="wb-syncres__notes">共 {{ drawer.rows.length }} 行 · 借方 {{ yuan(drawer.totals ? drawer.totals.debitCents : 0) }} · 贷方 {{ yuan(drawer.totals ? drawer.totals.creditCents : 0) }}</p>
          <table class="wb-seq__table">
            <thead><tr><th>序号</th><th>科目</th><th>摘要</th><th class="wb-seq__num">借方</th><th class="wb-seq__num">贷方</th><th>辅助核算</th></tr></thead>
            <tbody>
              <tr v-for="l in drawer.rows" :key="l.id">
                <td>{{ l.lineNo }}</td>
                <td :title="l.subjectName">{{ l.subjectCode }} {{ l.subjectName }}</td>
                <td>{{ l.summary || '--' }}</td>
                <td class="wb-seq__num">{{ yuan(l.debitCents) }}</td>
                <td class="wb-seq__num">{{ yuan(l.creditCents) }}</td>
                <td>{{ l.auxText || '--' }}</td>
              </tr>
            </tbody>
          </table>
        </template>
        <div class="wb-confirm__actions">
          <button type="button" class="wb-btn" @click="closeDrawer">关闭</button>
        </div>
      </div>
    </div>
  </div>`,
};
