// 收款 → 发起「公司内部资金转帐审批表」（只暂存 OA 草稿箱，不提交）2026-12-18
// 用户口径：
//   ① 按当前项目（顶栏账簿）填写收款金额；
//   ② 其他（上交平台管理费）= 收款金额 × 比例（默认 1.5%，可改并记住上次），四舍五入到分；
//   ③ 转出金额（表单「小写」）= 收款金额 − 其他；其余 8 项扣款明细恒为 0；
//   ④ 备注 = 项目简称 + 项目工程款（如「松岭项目工程款」）；转款用途「往来款」为 OA 表单固定文字；
//   ⑤ 申请单位 / 转入转出账号开户行：后端读本地最新同类单 + 规则配置给出（props.data 的默认值）。
// 交互：填写 → 实时算其他/转出金额 → 点发起（后台 CDP 填表暂存，约 20–40 秒）→ 轮询记录直到有结果。
// 挂载方式：pages/Oa.js 的「收款」页签（tab.component），data/ctx 由 _page.js 框架传入。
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

/** 比例（百分数，非负，最多 4 位小数）→ 数字；不合法返回 null */
function parseRate(s) {
  const t = String(s == null ? '' : s).trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(t)) return null;
  const r = Number(t);
  return Number.isFinite(r) && r >= 0 && r <= 100 ? r : null;
}

/** 与后端 computeAmounts 同口径：其他 = 收款金额 × 比例，四舍五入到分（BigInt 精确半入） */
function calcFee(grossCents, rateText) {
  const s = String(rateText == null ? '' : rateText).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const dec = m[2] || '';
  const rn = BigInt(m[1] + dec);
  const rd = 10n ** BigInt(dec.length);
  const num = BigInt(grossCents) * rn;
  const den = rd * 100n;
  return Number((num * 2n + den) / (den * 2n));
}

// 状态文案（不用字典里的状态词，避免与业务状态混淆）
const STATUS_TEXT = { pending: '发起中', saved: '已暂存', failed: '未成功' };

export default {
  name: 'ReceiptApply',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      book: '', gross: '', rate: '', date: '', remark: '',
      defaults: null, records: [],
      busy: false, polling: false, pollLeft: 0, recordsLoading: false,
    });
    let timer = 0;

    function applyData(d, reset) {
      if (!d) return;
      st.defaults = d;
      st.records = d.records || [];
      if (reset) {
        st.book = d.book || '';
        st.rate = String(d.defaultRatio != null ? d.defaultRatio : 1.5);
        st.date = d.date || '';
        st.remark = d.remark || '';
      }
    }

    watch(() => props.data, (d) => {
      const bookChanged = !st.defaults || !d || d.book !== st.book;
      applyData(d, bookChanged);
      if (bookChanged) st.gross = '';
    }, { immediate: true });

    const blockers = computed(() => (st.defaults && st.defaults.blockers) || []);
    const accounts = computed(() => (st.defaults && st.defaults.accounts) || {});
    const pending = computed(() => st.records.find(r => r && r.status === 'pending') || null);

    const calc = computed(() => {
      const g = parseCents(st.gross);
      const rate = parseRate(st.rate);
      if (g == null || rate == null) return null;
      const fee = calcFee(g, st.rate);
      if (fee == null) return null;
      return { gross: g, rate, fee, transfer: g - fee, valid: fee < g };
    });

    const canSubmit = computed(() => !st.busy && !blockers.value.length && !!calc.value && calc.value.valid && !pending.value);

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
      if (r.status === 'saved') return '待 OA 提交';
      return '填表暂存中';
    };

    async function refreshRecords() {
      if (st.recordsLoading) return;
      st.recordsLoading = true;
      try {
        const d = await api.receipt.context(st.book || (props.ctx && props.ctx.book) || null);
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
          const d = await api.receipt.context(st.book || null);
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

    async function submit() {
      if (st.busy) return;
      const c = calc.value;
      if (!c) { toast('请填写大于 0 的收款金额（最多两位小数）和 0–100 的比例', 'warn'); return; }
      if (!c.valid) { toast('其他（管理费）不能大于等于收款金额，请检查比例', 'warn'); return; }
      st.busy = true;
      try {
        const r = await api.receipt.apply({
          book: st.book, grossCents: c.gross, feeRate: st.rate.trim(), docDate: st.date, remark: st.remark,
        });
        if (r && r.record) {
          const rec = r.record;
          st.records = [rec, ...st.records.filter(x => x && x.id !== rec.id)];
          st.rate = String(rec.feeRate != null ? rec.feeRate : st.rate);
          notify(`已开始发起：收款 ¥${yuanText(rec.grossCents)}，其他 ¥${yuanText(rec.feeCents)}，转出 ¥${yuanText(rec.transferCents)}（后台填表暂存，约 20–40 秒）`, 'ok', 8000);
        }
        startPoll();
      } catch (e) {
        toast('发起失败：' + ((e && e.message) || e), 'danger');
      } finally { st.busy = false; }
    }

    onBeforeUnmount(stopPoll);

    return {
      st, blockers, accounts, pending, calc, canSubmit, statusText, oaText, rowNote,
      submit, refreshRecords, yuanText,
    };
  },
  template: `<div class="wb-ep-page wb-receipt" data-view="oa-receipt">
  <div v-if="blockers.length" class="wb-ep-hint" data-tone="danger" role="alert">
    暂时不能发起：<span v-for="(b, i) in blockers" :key="i">{{ i ? '；' : '' }}{{ b }}</span>
  </div>

  <div class="wb-ep-subcard">
    <div class="wb-ep-panel__bar">
      <span class="wb-ep-panel__title">收款信息{{ st.defaults && st.defaults.bookLabel ? ' · ' + st.defaults.bookLabel : '' }}</span>
      <span class="wb-ep-muted">申请单位：{{ (st.defaults && st.defaults.projectName) || '--' }}</span>
      <span class="wb-ep-grow"></span>
      <span class="wb-ep-muted">转款用途：{{ (st.defaults && st.defaults.purpose) || '往来款' }}</span>
    </div>

    <div class="wb-receipt__grid">
      <label class="wb-receipt__field">
        <span>收款金额（元）</span>
        <input class="wb-confirm__input" inputmode="decimal" placeholder="0.00" :value="st.gross" @input="st.gross = $event.target.value" />
      </label>
      <label class="wb-receipt__field">
        <span>管理费比例（%）</span>
        <input class="wb-confirm__input" inputmode="decimal" placeholder="1.5" :value="st.rate" @input="st.rate = $event.target.value" />
      </label>
      <label class="wb-receipt__field">
        <span>日期</span>
        <input type="date" class="wb-confirm__input" :value="st.date" @input="st.date = $event.target.value" />
      </label>
      <label class="wb-receipt__field">
        <span>备注</span>
        <input class="wb-confirm__input" :value="st.remark" @input="st.remark = $event.target.value" />
      </label>
      <div class="wb-receipt__field">
        <span>转入开户行</span>
        <span class="wb-receipt__val">{{ accounts.toBank || '--' }}</span>
      </div>
      <div class="wb-receipt__field">
        <span>转入账号</span>
        <span class="wb-receipt__val">{{ accounts.toAcct || '--' }}</span>
      </div>
      <div class="wb-receipt__field">
        <span>转出开户行</span>
        <span class="wb-receipt__val">{{ accounts.fromBank || '--' }}</span>
      </div>
      <div class="wb-receipt__field">
        <span>转出账号</span>
        <span class="wb-receipt__val">{{ accounts.fromAcct || '--' }}</span>
      </div>
    </div>

    <div class="wb-receipt__sum">
      <div class="wb-receipt__sumcell">
        <span class="wb-receipt__sumlabel">收款金额</span>
        <span class="wb-receipt__sumval">¥{{ calc ? yuanText(calc.gross) : '--' }}</span>
      </div>
      <div class="wb-receipt__sumcell">
        <span class="wb-receipt__sumlabel">其他（上交平台管理费）</span>
        <span class="wb-receipt__sumval">¥{{ calc ? yuanText(calc.fee) : '--' }}</span>
      </div>
      <div class="wb-receipt__sumcell">
        <span class="wb-receipt__sumlabel">转出金额</span>
        <span class="wb-receipt__sumval wb-ep-total">¥{{ calc && calc.valid ? yuanText(calc.transfer) : '--' }}</span>
      </div>
    </div>

    <div class="wb-receipt__actions">
      <button type="button" class="wb-btn" data-variant="primary" :disabled="!canSubmit" @click="submit">{{ st.busy ? '提交中…' : '发起（暂存到 OA 草稿箱）' }}</button>
      <span v-if="calc && !calc.valid" class="wb-receipt__err">其他（管理费）不能大于等于收款金额，请检查比例</span>
      <span v-else-if="pending" class="wb-ep-muted">#{{ pending.id }} 填表暂存中（约 20–40 秒）</span>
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
            <th class="wb-ep-c-money wb-ep-r">收款金额</th>
            <th class="wb-ep-c-num wb-ep-r">比例</th>
            <th class="wb-ep-c-money wb-ep-r">其他</th>
            <th class="wb-ep-c-money wb-ep-r">转出金额</th>
            <th class="wb-ep-c-note">备注</th>
            <th class="wb-ep-c-state">状态</th>
            <th class="wb-ep-c-voucher">OA 编号</th>
            <th class="wb-ep-c-note">说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!st.records.length"><td colspan="10" class="wb-table-empty">当前项目还没有收款发起记录</td></tr>
          <tr v-for="r in st.records" :key="r.id">
            <td class="wb-mono">{{ r.createdAt || '--' }}</td>
            <td class="wb-mono">{{ r.docDate || '--' }}</td>
            <td class="wb-money wb-ep-r">¥{{ r.grossText || yuanText(r.grossCents) }}</td>
            <td class="wb-ep-r wb-mono">{{ r.feeRate }}%</td>
            <td class="wb-money wb-ep-r">¥{{ r.feeText || yuanText(r.feeCents) }}</td>
            <td class="wb-money wb-ep-r">¥{{ r.transferText || yuanText(r.transferCents) }}</td>
            <td :title="r.remark">{{ r.remark || '--' }}</td>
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
