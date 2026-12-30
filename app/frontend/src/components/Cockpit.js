// 单项目驾驶舱（2026-12-20 阶段 4）—— 财务看板「驾驶舱」页签（tab.component）
// 一屏五区：① 钱流（合同 → 开票 → 收款 + 分税率进度 + 垫资缺口）② 收入与回款 ③ 成本与费用 ④ 资金与税费 ⑤ 健康提示
// 每个大数字都可点开看构成（ComposeDrawer）；累计口径自账套首期至 asOf。
import { ref, computed, watch, onMounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app } from '../stores/app.js';
import { yuan } from '../lib/format.js';
import ComposeDrawer from './ComposeDrawer.js';
import CaliberDrawer from './CaliberDrawer.js';
import FixHint from './FixHint.js';

export default {
  name: 'Cockpit',
  components: { ComposeDrawer, CaliberDrawer, FixHint },
  props: { data: { default: null }, ctx: { type: Object, default: () => ({}) } },
  setup(props) {
    const book = computed(() => (props.ctx && props.ctx.book) || app.book || '');
    const bookLabel = computed(() => { const p = app.projects.find(x => x.key === book.value); return p ? p.label : book.value; });
    const d = ref(null);
    const loading = ref(false);
    const err = ref('');
    const errCode = ref('');
    const compose = ref({ open: false, metric: '', label: '' });
    const cal = ref({ open: false, id: '' });

    async function load() {
      if (!book.value) return;
      loading.value = true; err.value = ''; errCode.value = '';
      try { d.value = await api.cockpit.project(book.value, null); }
      catch (e) { err.value = (e && e.message) || '加载失败'; errCode.value = (e && e.code) || ''; d.value = null; }
      finally { loading.value = false; }
    }
    function openCompose(metric, label) { compose.value = { open: true, metric, label }; }
    function closeCompose() { compose.value = { open: false, metric: '', label: '' }; }
    function openCaliber(id) { cal.value = { open: true, id }; }
    function closeCaliber() { cal.value = { open: false, id: '' }; }
    function printPage() { try { window.print(); } catch (e) { /* 浏览器不支持打印时忽略 */ } }
    function onComposeCaliber(id) { closeCompose(); if (id) openCaliber(id); }

    const pctText = bp => (bp == null ? '--' : (Number(bp) / 100).toFixed(1) + '%');
    const gapTone = computed(() => { const g = d.value && d.value.gapCents; return g == null ? null : (g > 0 ? 'danger' : 'ok'); });
    const targetText = computed(() => {
      const x = d.value;
      if (!x) return '';
      if (x.targetCostCents == null) return '目标成本未维护';
      return `占目标成本 ${pctText(x.costVsTargetBp)}`;
    });
    const zone5 = computed(() => {
      const x = d.value;
      if (!x) return [];
      const out = [];
      if (x.profileMissing) out.push({ tone: 'warn', text: '未维护合同档案：合同额、分税率进度、目标成本为空' });
      if (x.from == null) out.push({ tone: 'warn', text: '该账簿还没有余额数据' });
      if (x.invoice.rows === 0) out.push({ tone: 'info', text: '还没有易税销项明细：累计开票为 0' });
      if (x.plan.rows === 0 && x.plan.adjustRows === 0) out.push({ tone: 'info', text: '还没有资金计划数据：资金计划结算额为 0' });
      if (x.gapCents > 0) out.push({ tone: 'danger', text: `垫资缺口为正 ${yuan(x.gapCents)}：累计成本费用已超过累计收款` });
      if (x.safety && x.safety.balanceCents < 0) out.push({ tone: 'danger', text: `安措费已使用超过合同安措费 ${yuan(-x.safety.balanceCents)}` });
      if (!out.length) out.push({ tone: 'ok', text: '暂无明显需要留意的事项' });
      return out;
    });

    watch(() => book.value, load);
    onMounted(load);

    return { book, bookLabel, d, loading, err, errCode, compose, cal, load, openCompose, closeCompose, openCaliber, closeCaliber, onComposeCaliber, pctText, gapTone, targetText, zone5, yuan, printPage };
  },
  template: `<div class="wb-ck" data-cockpit>
    <div class="wb-ck__head">
      <div>
        <h3 class="wb-ck__title">{{ bookLabel }} · 单项目驾驶舱</h3>
        <p class="wb-ck__sub">
          <template v-if="d">累计口径 {{ d.from || '--' }} 至 {{ d.to || '--' }}</template>
          <template v-else>正在加载…</template>
        </p>
      </div>
      <div class="wb-ck__acts">
        <button type="button" class="wb-btn" @click="printPage">打印 / 导出 PDF</button>
        <button type="button" class="wb-btn" :disabled="loading" @click="load">{{ loading ? '加载中…' : '刷新' }}</button>
      </div>
    </div>
    <p v-if="err" class="wb-ck__err">{{ err }}</p>
    <FixHint v-if="err && errCode" :code="errCode" />

    <template v-if="d">
      <section class="wb-ck__zone">
        <h4>① 项目进度（钱流）<button type="button" class="wb-cal__help" aria-label="看累计口径" @click="openCaliber('K-65')">?</button></h4>
        <div class="wb-ck__flow">
          <button type="button" class="wb-ck__num" @click="openCompose('contract.total', '合同总金额（含税）')">
            <span>合同额（含税）</span><b>{{ yuan(d.contract.inclCents) }}</b><small>不含税 {{ yuan(d.contract.exclCents) }} · 税额 {{ yuan(d.contract.taxCents) }}</small>
          </button>
          <i class="wb-ck__arrow">→</i>
          <button type="button" class="wb-ck__num" @click="openCompose('invoice.total', '累计开票（= 累计结算）')">
            <span>累计开票（= 累计结算）</span><b>{{ yuan(d.invoice.totalCents) }}</b><small>不含税 {{ yuan(d.invoice.noTaxCents) }} · 税额 {{ yuan(d.invoice.taxCents) }}</small>
          </button>
          <i class="wb-ck__arrow">→</i>
          <div class="wb-ck__num wb-ck__num--static">
            <span>累计收款</span><b>{{ yuan(d.receivedCents) }}</b><small>收款率 {{ pctText(d.receivedRateBp) }}</small>
          </div>
        </div>
        <div v-if="d.contract.rateProgress.length" class="wb-ck__rates">
          <div v-for="r in d.contract.rateProgress" :key="r.key" class="wb-ck__rate">
            <span>{{ r.label }}</span>
            <progress class="wb-ck__prog" :value="Math.min(100, Math.round(r.pctBp / 100))" max="100"></progress>
            <span class="wb-ck__ratetext">已开票 {{ yuan(r.invoicedCents) }} / 合同 {{ yuan(r.contractCents) }} · {{ pctText(r.pctBp) }}</span>
          </div>
          <div><button type="button" class="wb-cal__help" aria-label="看分税率进度口径" @click="openCaliber('K-67')">?</button></div>
        </div>
        <p v-else class="wb-ck__hint"><button type="button" class="wb-cal__help" aria-label="看分税率进度口径" @click="openCaliber('K-67')">?</button> 未维护合同档案</p>
        <div class="wb-ck__gap" :data-tone="gapTone">
          <span>垫资缺口</span>
          <b>{{ yuan(d.gapCents) }}</b>
          <button type="button" class="wb-cal__help" aria-label="看垫资缺口口径" @click="openCaliber('K-72')">?</button>
          <small>累计成本费用 {{ yuan(d.costTotalCents) }} − 累计收款 {{ yuan(d.receivedCents) }}</small>
        </div>
        <div class="wb-ck__mini">
          <span>目标成本：{{ d.targetCostCents == null ? '未维护' : yuan(d.targetCostCents) }}<template v-if="d.targetCostCents != null">（{{ targetText }}）</template></span>
          <span>累计成本 + 费用：{{ yuan(d.costTotalCents) }}</span>
          <span>累计付款：{{ yuan(d.paidCents) }}</span>
          <span>应付余额：{{ yuan(d.apBalanceCents) }}</span>
        </div>
      </section>

      <section class="wb-ck__zone">
        <h4>② 收入与回款<button type="button" class="wb-cal__help" aria-label="看累计开票口径" @click="openCaliber('K-66')">?</button></h4>
        <div class="wb-ck__grid4">
          <div class="wb-ck__cell"><span>累计开票（含税）</span><b>{{ yuan(d.invoice.totalCents) }}</b></div>
          <div class="wb-ck__cell"><span>不含税</span><b>{{ yuan(d.invoice.noTaxCents) }}</b></div>
          <div class="wb-ck__cell"><span>税额</span><b>{{ yuan(d.invoice.taxCents) }}</b></div>
          <div class="wb-ck__cell"><span>应收账款余额</span><b>{{ yuan(d.arBalanceCents) }}</b></div>
        </div>
        <table v-if="d.invoice.byRate.length" class="wb-pp__table">
          <thead><tr><th>税率</th><th class="wb-seq__num">价税合计</th><th class="wb-seq__num">不含税</th><th class="wb-seq__num">税额</th><th class="wb-seq__num">笔数</th></tr></thead>
          <tbody>
            <tr v-for="g in d.invoice.byRate" :key="g.rateBp">
              <td>{{ g.label }}</td>
              <td class="wb-seq__num">{{ yuan(g.inclCents) }}</td>
              <td class="wb-seq__num">{{ yuan(g.noTaxCents) }}</td>
              <td class="wb-seq__num">{{ yuan(g.taxCents) }}</td>
              <td class="wb-seq__num">{{ g.rows }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="wb-ck__hint">还没有易税销项明细。</p>
      </section>

      <section class="wb-ck__zone">
        <h4>③ 成本与费用<button type="button" class="wb-cal__help" aria-label="看累计成本费用口径" @click="openCaliber('K-71')">?</button></h4>
        <div class="wb-ck__grid4">
          <button type="button" class="wb-ck__cell wb-ck__cell--btn" @click="openCompose('cost.total', '累计成本 + 费用 + 税金及附加')"><span>累计成本 + 费用 + 税金及附加</span><b>{{ yuan(d.costTotalCents) }}</b></button>
          <div class="wb-ck__cell"><span>累计成本（5501）</span><b>{{ yuan(d.costCents) }}</b></div>
          <div class="wb-ck__cell"><span>累计费用（6602 / 6603）</span><b>{{ yuan(d.expenseCents) }}</b></div>
          <div class="wb-ck__cell"><span>税金及附加（6403）</span><b>{{ yuan(d.taxSurchargeCents) }}</b></div>
        </div>
        <div v-if="d.safety" class="wb-ck__mini">
          <span>安措费：合同 {{ yuan(d.safety.inclCents) }}</span>
          <span>已支付 {{ yuan(d.safety.paidCents) }}</span>
          <span>已使用 {{ yuan(d.safety.usedCents) }}</span>
          <span :data-tone="d.safety.balanceCents < 0 ? 'danger' : null">余额 {{ yuan(d.safety.balanceCents) }}</span>
        </div>
      </section>

      <section class="wb-ck__zone">
        <h4>④ 资金与税费<button type="button" class="wb-cal__help" aria-label="看资金头寸口径" @click="openCaliber('K-78')">?</button></h4>
        <div class="wb-ck__grid4">
          <button type="button" class="wb-ck__cell wb-ck__cell--btn" @click="openCompose('funds.total', '资金头寸')"><span>资金头寸</span><b>{{ yuan(d.fundsCents) }}</b></button>
          <button type="button" class="wb-ck__cell wb-ck__cell--btn" @click="openCompose('ap.balance', '应付账款余额')"><span>应付账款余额</span><b>{{ yuan(d.apBalanceCents) }}</b></button>
          <div class="wb-ck__cell"><span>应交税费（2221）</span><b>{{ yuan(d.taxPayableCents) }}</b></div>
          <button type="button" class="wb-ck__cell wb-ck__cell--btn" @click="openCompose('plan.exec', '资金计划结算额')"><span>资金计划结算额</span><b>{{ yuan(d.plan.settleCents) }}</b></button>
        </div>
        <div class="wb-ck__mini">
          <span>资金计划已付 {{ yuan(d.plan.paidCents) }}</span>
          <span>资金计划欠付 {{ yuan(d.plan.debtCents) }}</span>
          <span>资金计划已批 {{ yuan(d.plan.approvedCents) }}<template v-if="d.plan.adjustApprovedCents">（含调整 {{ yuan(d.plan.adjustApprovedCents) }}）</template></span>
          <span>累计付款（银行 / 内部往来贷方）{{ yuan(d.paidCents) }}</span>
        </div>
      </section>

      <section class="wb-ck__zone">
        <h4>⑤ 健康提示</h4>
        <ul class="wb-ck__health">
          <li v-for="(x, i) in zone5" :key="i" :data-tone="x.tone">{{ x.text }}</li>
        </ul>
      </section>
    </template>

    <ComposeDrawer :open="compose.open" :book="book" :metric="compose.metric" :label="compose.label" :as-of="d ? d.to : ''" @close="closeCompose" @caliber="onComposeCaliber" />
    <CaliberDrawer :open="cal.open" :id="cal.id" @close="closeCaliber" />
  </div>`,
};
