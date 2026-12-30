// 借款 → 发起「借款凭单（易税）」（只暂存 OA 草稿箱，不提交）2026-12-23
// 用户口径：
//   ① 按当前项目（顶栏账簿）只填借款金额，用于日常发起税金备用金借款；
//   ② 机关/项目、借款用途（备用金借款）、公司名称/所属部门/财务组织、收款人/实际收款人（项目负责人）
//      全部由后端读规则配置给出（props.data 的默认值）；
//   ③ 收款金额 = 借款金额，大写 / 可冲账金额 / 收款金额合计由 OA 表单联动生成；
//   ④ 参考单据 示例单号；发起后只暂存到 OA 草稿箱，提交由你在 OA 里确认。
// 交互：填借款金额 → 点发起（后台 CDP 填表暂存，约 20–40 秒）→ 轮询记录直到有结果。
// 挂载方式：pages/Oa.js 的「借款」页签（tab.component），data/ctx 由 _page.js 框架传入。
import { reactive, computed, watch, onBeforeUnmount } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify } from '../stores/app.js';

const yuanText = (cents) => (cents == null ? '--' : (Number(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

/** 输入框金额（元，最多两位小数）→ 分；不合法返回 null */
function parseCents(s) {
  const t = String(s == null ? '' : s).replace(/[,，\s]/g, '');
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const dec = (m[2] || '').padEnd(2, '0');
  const v = Number(m[1]) * 100 + Number(dec);
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

// 状态文案（不用字典里的状态词，避免与业务状态混淆）
const STATUS_TEXT = { pending: '发起中', saved: '已暂存', failed: '未成功' };

export default {
  name: 'LoanApply',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      book: '', amount: '',
      defaults: null, records: [],
      busy: false, polling: false, pollLeft: 0, recordsLoading: false,
      dup: null,
    });
    let timer = 0;

    function applyData(d, reset) {
      if (!d) return;
      st.defaults = d;
      st.records = d.records || [];
      if (reset) st.book = d.book || '';
    }

    watch(() => props.data, (d) => {
      const bookChanged = !st.defaults || !d || d.book !== st.book;
      applyData(d, bookChanged);
      if (bookChanged) st.amount = '';
    }, { immediate: true });

    const blockers = computed(() => (st.defaults && st.defaults.blockers) || []);
    const payeeName = computed(() => (st.defaults && st.defaults.payee) || '--');
    const pending = computed(() => st.records.find(r => r && r.status === 'pending') || null);
    const amountCents = computed(() => parseCents(st.amount));
    const canSubmit = computed(() => !st.busy && !blockers.value.length && amountCents.value != null && !pending.value);

    const statusText = (r) => (r && STATUS_TEXT[r.status]) || (r && r.status) || '--';
    const oaText = (r) => {
      if (!r) return '--';
      if (r.oaDocNo) return r.oaDocNo;
      if (r.oaFdId) return r.oaFdId;
      return '--';
    };
    const rowNote = (r) => {
      if (!r) return '';
      if (r.status === 'failed') return r.error || '未成功';
      if (r.status === 'saved') return r.oaId ? `待 OA 提交（已关联单据 #${r.oaId}）` : '待 OA 提交';
      return '填表暂存中';
    };

    async function refreshRecords() {
      if (st.recordsLoading) return;
      st.recordsLoading = true;
      try {
        const d = await api.loan.context(st.book || (props.ctx && props.ctx.book) || null);
        if (d) {
          st.defaults = d;
          st.records = d.records || [];
        }
      } catch (e) { /* 轮询/刷新失败不打断页面 */ }
      finally { st.recordsLoading = false; }
    }

    function stopPoll() { if (timer) { clearTimeout(timer); timer = 0; } st.polling = false; }

    function startPoll() {
      stopPoll();
      st.polling = true; st.pollLeft = 40;
      const tick = async () => {
        try {
          const d = await api.loan.context(st.book || null);
          if (d) { st.defaults = d; st.records = d.records || []; }
          if (!(d && (d.records || []).some(r => r && r.status === 'pending'))) {
            stopPoll();
            emit('reload');
            return;
          }
        } catch (e) { /* 还没收尾，继续等 */ }
        if (st.pollLeft <= 0) {
          stopPoll();
          notify('填表仍在进行，稍后点「刷新记录」看结果', 'warn');
          return;
        }
        st.pollLeft -= 1;
        timer = setTimeout(tick, 3000);
      };
      timer = setTimeout(tick, 2500);
    }

    async function submit(force) {
      if (st.busy) return;
      const c = amountCents.value;
      if (c == null) { toast('请填写大于 0 的借款金额（最多两位小数）', 'warn'); return; }
      st.busy = true;
      try {
        const body = { book: st.book, amountCents: c };
        if (force === true) body.confirmDuplicate = true;
        const r = await api.loan.apply(body);
        if (r && r.needConfirm) {
          st.dup = { message: r.message || '同项目同金额借款短时间内重复发起', duplicates: r.duplicates || [] };
          toast('同金额借款短时间内重复发起，请确认', 'warn');
          return;
        }
        st.dup = null;
        if (r && r.record) {
          const rec = r.record;
          st.records = [rec, ...st.records.filter(x => x && x.id !== rec.id)];
          notify(`已开始发起：借款 ¥${yuanText(rec.amountCents)}（后台填表暂存，约 20–40 秒）`, 'ok', 8000);
        }
        startPoll();
      } catch (e) {
        toast('发起失败：' + ((e && e.message) || e), 'danger');
      } finally { st.busy = false; }
    }
    function cancelDup() { st.dup = null; }

    onBeforeUnmount(stopPoll);

    return {
      st, blockers, payeeName, pending, amountCents, canSubmit, statusText, oaText, rowNote,
      submit, cancelDup, refreshRecords, yuanText,
    };
  },
  template: `<div class="wb-ep-page wb-loan" data-view="oa-loan">
  <div v-if="blockers.length" class="wb-ep-hint" data-tone="danger" role="alert">
    暂时不能发起：<span v-for="(b, i) in blockers" :key="i">{{ i ? '；' : '' }}{{ b }}</span>
  </div>

  <div class="wb-ep-subcard">
    <div class="wb-ep-panel__bar">
      <span class="wb-ep-panel__title">借款信息{{ st.defaults && st.defaults.bookLabel ? ' · ' + st.defaults.bookLabel : '' }}</span>
      <span class="wb-ep-muted">所属部门：{{ (st.defaults && st.defaults.projectName) || '--' }}</span>
      <span class="wb-ep-grow"></span>
      <span class="wb-ep-muted">借款用途：{{ (st.defaults && st.defaults.purpose) || '--' }}</span>
    </div>

    <div class="wb-receipt__grid">
      <label class="wb-receipt__field">
        <span>借款金额（元）</span>
        <input class="wb-confirm__input" inputmode="decimal" placeholder="0.00" :value="st.amount" @input="st.amount = $event.target.value" />
      </label>
      <div class="wb-receipt__field">
        <span>日期（默认当天）</span>
        <span class="wb-receipt__val">{{ (st.defaults && st.defaults.date) || '--' }}</span>
      </div>
      <div class="wb-receipt__field">
        <span>公司名称</span>
        <span class="wb-receipt__val">{{ (st.defaults && st.defaults.companyName) || '--' }}</span>
      </div>
      <div class="wb-receipt__field">
        <span>财务组织</span>
        <span class="wb-receipt__val">{{ (st.defaults && st.defaults.orgName) || '--' }}</span>
      </div>
      <div class="wb-receipt__field">
        <span>收款人 / 实际收款人</span>
        <span class="wb-receipt__val">{{ (st.defaults && st.defaults.payee) || '--' }}</span>
      </div>
    </div>

    <div class="wb-receipt__sum">
      <div class="wb-receipt__sumcell">
        <span class="wb-receipt__sumlabel">借款金额</span>
        <span class="wb-receipt__sumval wb-ep-total">¥{{ amountCents != null ? yuanText(amountCents) : '--' }}</span>
      </div>
    </div>

    <div v-if="st.dup" class="wb-ep-hint" data-tone="danger" role="alert">
      {{ st.dup.message }}
      <div class="wb-ep-dupacts">
        <button type="button" class="wb-btn" data-variant="danger" :disabled="st.busy" @click="submit(true)">仍要发起（不是重复）</button>
        <button type="button" class="wb-btn" :disabled="st.busy" @click="cancelDup">取消</button>
      </div>
    </div>

    <div class="wb-receipt__actions">
      <button type="button" class="wb-btn" data-variant="primary" :disabled="!canSubmit" @click="submit(false)">{{ st.busy ? '提交中…' : '发起（暂存到 OA 草稿箱）' }}</button>
      <span v-if="pending" class="wb-ep-muted">#{{ pending.id }} 填表暂存中（约 20–40 秒）</span>
      <span class="wb-ep-grow"></span>
      <span v-if="st.polling" class="wb-ep-muted">结果轮询中…（{{ st.pollLeft }}）</span>
      <button type="button" class="wb-btn" :disabled="st.recordsLoading" @click="refreshRecords">{{ st.recordsLoading ? '刷新中…' : '刷新记录' }}</button>
    </div>
  </div>

  <div class="wb-ep-panel">
    <div class="wb-ep-panel__bar">
      <span class="wb-ep-panel__title">发起记录 · {{ st.records.length }} 条</span>
    </div>
    <div class="wb-ep-panel__scroll">
      <table class="wb-table wb-receipt__table">
        <thead>
          <tr>
            <th class="wb-ep-c-time">发起时间</th>
            <th class="wb-ep-c-date">表单日期</th>
            <th class="wb-ep-c-money wb-ep-r">借款金额</th>
            <th class="wb-ep-c-note">大写</th>
            <th class="wb-ep-c-note">借款用途</th>
            <th class="wb-ep-c-note">收款人</th>
            <th class="wb-ep-c-state">状态</th>
            <th class="wb-ep-c-voucher">OA 编号</th>
            <th class="wb-ep-c-note">说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!st.records.length"><td colspan="9" class="wb-table-empty">当前项目还没有借款发起记录</td></tr>
          <tr v-for="r in st.records" :key="r.id">
            <td class="wb-mono">{{ r.createdAt || '--' }}</td>
            <td class="wb-mono">{{ r.docDate || '--' }}</td>
            <td class="wb-money wb-ep-r">¥{{ r.amountText || yuanText(r.amountCents) }}</td>
            <td :title="r.amountUpper">{{ r.amountUpper || '--' }}</td>
            <td>{{ r.purpose || '--' }}</td>
            <td>{{ r.payee || '--' }}</td>
            <td><span :data-status="r.status">{{ statusText(r) }}</span></td>
            <td class="wb-mono" :title="oaText(r)">{{ oaText(r) }}</td>
            <td :class="r.status === 'failed' ? 'wb-ep-block' : 'wb-ep-muted'" :title="rowNote(r)">{{ rowNote(r) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</div>`,
};
