// 财务看板 v2：一屏多卡（12 列栅格）。
// 数据来自 GET /api/finance/board 的 dashboard 字段（backend/app/queries/index.js#boardDashboard）。
// 设计约定：
//   · 卡大小 = 重要性（跨 3/4/6/8 列），行高均分视口，一屏铺满；明细行按屏高自动增减，不裁切；
//   · 明细只在卡内出前几行，完整清单走「展开」浮层（不跳页、不挤压栅格）；
//   · 语义色只有三种：中性 / 琥珀=关注 / 红=异常；其余一律主题灰阶；
//   · 缺数据源的维度在卡内显式标注（不静默留空）。
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } from '../vue.js';
import { yuan, countText } from '../lib/format.js';

const pct = (a, b) => (b ? Math.round((a * 1000) / b) / 10 : null);

export default {
  name: 'BoardGrid',
  props: {
    data: { type: Object, required: true },
    ctx: { type: Object, default: () => ({}) },
  },
  setup(props) {
    const dash = computed(() => props.data.dashboard || null);
    const drill = ref(null);          // 浮层：'ap' | 'tax' | 'burden' | 'cost' | 'staff' | 'funds' | 'ar' | 'prepay' | 'deduct' | 'fresh'

    // 明细行数自适应：每个列表容器按自己的剩余高度算能放几行。
    // 固定行数在 1080/900/768 三档下必然有一档被裁切或留白，所以就量一次。
    // 初值给 9（先多渲染），量完收敛；容器高度由 flex 决定，不随行数变化，量一次即可。
    const fit = reactive({ apDetail: 9, apSup: 9, tax: 9, burden: 9, cost: 9, staff: 9, ar: 9, prepay: 9, risk: 9, fresh: 9 });
    let ro = null;
    function measureBox(box) {
      const key = box.dataset.fit;
      if (!(key in fit)) return;
      const h = box.clientHeight;
      if (!h) return;
      const probe = box.querySelector('.wb-brow');
      const unit = (probe ? probe.getBoundingClientRect().height : 17) + 2;   // 2 = .wb-brows 的 row-gap
      const n = Math.max(1, Math.floor((h - 3) / unit));
      if (fit[key] !== n) fit[key] = n;   // 改 fit 会让行数变化，但容器高度由 flex 定，不会震荡
    }
    /** 重新挂观察：行数变化后盒子会被 Vue 重绘，旧引用可能失效 */
    function bindMeasure() {
      if (typeof document === 'undefined') return;
      if (!ro) ro = new ResizeObserver(entries => entries.forEach(e => measureBox(e.target)));
      document.querySelectorAll('.wb-bcard .wb-brows[data-fit]').forEach(box => { ro.observe(box); measureBox(box); });
    }
    const scheduleMeasure = () => nextTick(() => requestAnimationFrame(bindMeasure));
    const onResize = () => scheduleMeasure();
    onMounted(() => { window.addEventListener('resize', onResize); scheduleMeasure(); });
    onBeforeUnmount(() => { window.removeEventListener('resize', onResize); if (ro) ro.disconnect(); });
    watch(() => props.data, scheduleMeasure);
    watch(fit, () => nextTick(() => requestAnimationFrame(bindMeasure)));

    const money = (c) => yuan(c, '--');
    const num = (n) => countText(n);
    // 金额单位换算：cents → 元 是 /100；因此 万元 = cents/1e6、亿元 = cents/1e10。
    // 2026-12-08：初版误按 v/10000 算万元（差 100 倍，3,617,207.09 元 显示成 3.62 亿），已修。
    const wan = (c) => {
      const v = Math.abs(Number(c) || 0);
      if (v >= 10000000000) return (v / 10000000000).toFixed(2) + ' 亿';
      if (v >= 1000000) return (v / 1000000).toFixed(2) + ' 万';
      return money(c);
    };
    const pctText = (a, b) => { const p = pct(a, b); return p === null ? '--' : p.toFixed(1) + '%'; };
    const tail = (list, n) => (Array.isArray(list) ? list.slice(0, n) : []);
    const maxAbs = (list) => (Array.isArray(list) && list.length ? Math.max(...list.map(x => Math.abs(Number(x.cents) || 0)), 1) : 1);
    // 条形宽度：组件里禁止内联 style（tests/frontend/static.test.js），
    // 沿用 RefreshProgress 的 data-pct 分档写法，CSS 里按 10% 一档给宽度。
    const pct10 = (v, max) => {
      const r = max ? (Math.abs(Number(v) || 0) * 100) / max : 0;
      return Math.max(10, Math.min(100, Math.round(r / 10) * 10));
    };
    const delta = (cur, prev) => (prev === null || prev === undefined ? null : Number(cur || 0) - Number(prev || 0));
    // 口径与新鲜度卡片：固定行 + 缺数据源 + 告警合并成一个列表，交给按屏高裁剪（避免半行被切）
    const freshRows = computed(() => {
      const D = dash.value; if (!D || !D.freshness) return [];
      const F = D.freshness;
      const rows = [{ key: 'asOf', nm: '余额快照', am: F.asOf ? '已抓取' : '缺', tone: F.asOf ? 'ok' : 'danger' }];
      for (const x of (F.notAvailable || [])) rows.push({ key: 'na:' + x.key, nm: x.label, am: '缺数据源', tone: 'warn', title: x.reason });
      for (const x of (F.missing || [])) rows.push({ key: 'm:' + x, nm: '告警', am: x, tone: 'danger' });
      return rows;
    });

    // 每张卡的「点开看全部」模型：统一成表格，模板只负责画
    const drillModel = computed(() => {
      const k = drill.value; const D = dash.value; const d = props.data;
      if (!k || !D) return null;
      const T = (head, rows, align, foot) => ({ head, rows, align: align || [], foot: foot || null });
      if (k === 'ap') return {
        title: '应付账款 · 科目明细 + 供应商清单', code: '2202',
        tables: [
          T(['明细科目', '余额'], D.ap.detail.map(x => [x.code + ' ' + x.name, money(x.cents)]), ['', 'num'], ['2202 合计', money(D.ap.cents)]),
          T(['供应商（' + D.ap.supplierCount + ' 户）', '余额'], D.ap.suppliers.map(x => [x.name, money(x.cents)]), ['', 'num'], ['合计', money(D.ap.supplierTotalCents)]),
        ],
      };
      if (k === 'tax') return {
        title: '应交税费 · 子科目余额', code: '2221',
        tables: [T(['科目', '余额'], D.tax.items.map(x => [x.code + ' ' + x.label, money(x.direction === 'credit' ? -x.cents : x.cents)]), ['', 'num'], ['2221 合计', money(D.tax.totalCents)])],
      };
      if (k === 'burden') return {
        title: '已承担税金 · 按期间', code: '开票代垫',
        tables: [T(['期间', '凭证', '增值税', '附加税', '合计'], D.burden.list.map(x => [x.period, (x.vouchers || []).join('、') || '-', money(x.vatCents), money(x.surtaxCents), money(x.totalCents)]), ['', '', 'num', 'num', 'num'], ['本年累计', '', money(D.burden.ytdVatCents), money(D.burden.ytdSurtaxCents), money(D.burden.ytdTotalCents)])],
      };
      if (k === 'cost') return {
        title: '成本费用构成', code: '5501 + 期间费用',
        tables: [T(['分组', '本期金额', '占比'], (d.cost || []).map(x => [x.group, money(x.cents), pctText(x.cents, d.costTotal)]), ['', 'num', 'num'], ['合计', money(d.costTotal), '100%'])],
      };
      if (k === 'staff') return {
        title: '职工借款 · 全部人员', code: '122111',
        tables: [T(['人员', '余额'], (d.staffList || []).map(x => [x.name, money(x.cents)]), ['', 'num'], ['辅助合计', money((d.staffList || []).reduce((s, x) => s + Number(x.cents || 0), 0))])],
      };
      if (k === 'funds') return {
        title: '资金头寸', code: '100501 / 101201',
        tables: [T(['科目', '期末余额'], [['100501 ' + (D.funds.bank.name || '银行存款'), money(D.funds.bank.cents)], ['101201 ' + (D.funds.reserve.name || '备用金'), money(D.funds.reserve.cents)]], ['', 'num'], ['合计', money(D.funds.totalCents)])],
      };
      if (k === 'ar') return {
        title: '应收账款', code: '112201 − 112203',
        tables: [T(['项目', '金额'], [['112201 报工作量（借）', money(D.ar.grossCents)], ['112203 已收工作量款（贷）', money(D.ar.receivedCents)], ['其中 11220307 代付款（贷）', money(D.ar.prepayCents)]], ['', 'num'], ['净额', money(D.ar.netCents)])],
      };
      if (k === 'prepay') return {
        title: '预缴税金', code: '222113',
        tables: [T(['科目', '余额'], [['222113 预交增值税', money(D.prepay.prepaidCents)], ['222112 未交增值税', money(D.prepay.unpaidCents)], ['222102-04 附加税费', money(D.prepay.surtaxCents)]], ['', 'num'])],
      };
      if (k === 'deduct') return {
        title: '待认证进项', code: '222115',
        tables: [T(['项目', '金额'], [['222115 待认证进项税额（账面）', money(D.deduct.accountCents)], ['发票池待抵扣票面（全集团）', money(D.deduct.pendingCents)]], ['', 'num'])],
      };
      if (k === 'fresh') return {
        title: '口径与新鲜度', code: '数据体检',
        tables: [T(['项目', '值'], [
          ['期间', D.freshness.period], ['上期', D.freshness.prevPeriod || '--'],
          ['余额截至', D.freshness.asOf || '--'], ['抓取时间', D.freshness.pulledAt || '--'],
          ['科目行数', num(D.freshness.subjectRows)],
          ...(D.freshness.notAvailable || []).map(x => [x.label, '缺数据源：' + x.reason]),
          ...(D.freshness.missing || []).map(x => ['告警', x]),
        ], ['', ''])],
      };
      return null;
    });
    const closeDrill = () => { drill.value = null; };
    // 预缴抵减进度：已预缴 / 未交（超过 100% 按满格画）
    const prepayRate = computed(() => {
      const D = dash.value; if (!D) return 0;
      const p = pct(D.prepay.prepaidCents, D.prepay.unpaidCents);
      return p === null ? 0 : Math.min(100, Math.max(0, p));
    });

    return { dash, drill, drillModel, closeDrill, prepayRate, fit, money, num, wan, pctText, tail, maxAbs, pct10, delta, freshRows };
  },
  emits: ['reload'],
  template: `
  <div v-if="!dash" class="wb-board__empty">该账簿本期没有余额数据</div>
  <div v-else class="wb-board">
    <!-- 1 资金头寸 -->
    <article class="wb-bcard s3">
      <header><h3>资金头寸</h3><span class="wb-bcard__tag">100501 / 101201</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='funds'">展开</button></div></header>
      <div class="wb-bcard__val">{{ money(dash.funds.totalCents) }}<small>元</small></div>
      <div class="wb-bcard__sub">
        <span v-if="delta(dash.funds.bank.cents, dash.funds.prevBankCents) !== null"
          :data-tone="delta(dash.funds.bank.cents, dash.funds.prevBankCents) < 0 ? 'warn' : null">
          {{ delta(dash.funds.bank.cents, dash.funds.prevBankCents) >= 0 ? '↑' : '↓' }}
          {{ money(Math.abs(delta(dash.funds.bank.cents, dash.funds.prevBankCents))) }} 较上期</span>
        <span>银行占 <b>{{ pctText(dash.funds.bank.cents, dash.funds.totalCents) }}</b></span>
      </div>
      <div class="wb-brows">
        <div class="wb-brow" v-for="x in [{n:'银行存款',c:'100501',v:dash.funds.bank.cents},{n:'备用金',c:'101201',v:dash.funds.reserve.cents}]" :key="x.c">
          <span class="wb-brow__nm"><i>{{ x.c }}</i>{{ x.n }}</span><span class="wb-brow__am">{{ money(x.v) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.v, Math.max(Math.abs(dash.funds.bank.cents), Math.abs(dash.funds.reserve.cents), 1))"><i></i></div>
        </div>
      </div>
    </article>

    <!-- 2 应收账款 -->
    <article class="wb-bcard s3">
      <header><h3>应收账款（净）</h3><span class="wb-bcard__tag">112201 − 112203</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='ar'">展开</button></div></header>
      <div class="wb-bcard__val">{{ money(dash.ar.netCents) }}<small>元</small></div>
      <div class="wb-bcard__sub"><span>已收 <b>{{ wan(dash.ar.receivedCents) }}</b></span><span>收款率 <b>{{ dash.ar.rate === null ? '--' : dash.ar.rate.toFixed(1) + '%' }}</b></span></div>
      <div class="wb-bprog" :data-pct="pct10(dash.ar.rate || 0, 100)"><i data-tone="ok"></i></div>
      <div class="wb-brows" data-fit="ar">
        <div class="wb-brow" v-for="x in tail([{n:'报工作量',c:'112201',v:dash.ar.grossCents},{n:'已收工作量款',c:'112203',v:dash.ar.receivedCents},{n:'其中代付款',c:'11220307',v:dash.ar.prepayCents}], fit.ar)" :key="x.c">
          <span class="wb-brow__nm"><i>{{ x.c }}</i>{{ x.n }}</span><span class="wb-brow__am">{{ money(x.v) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.v, dash.ar.grossCents || 1)"><i></i></div>
        </div>
      </div>
    </article>

    <!-- 3 应付账款（明细 + 清单合并） -->
    <article class="wb-bcard s6">
      <header><h3>应付账款</h3><span class="wb-bcard__tag">2202 · 科目明细 + 供应商清单</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='ap'">展开全部</button></div></header>
      <div class="wb-bcard__val">{{ money(dash.ap.cents) }}<small>元</small></div>
      <div class="wb-bcard__sub">
        <span v-if="delta(dash.ap.cents, dash.ap.prevCents) !== null">{{ delta(dash.ap.cents, dash.ap.prevCents) >= 0 ? '↑' : '↓' }} {{ money(Math.abs(delta(dash.ap.cents, dash.ap.prevCents))) }} 较上期</span>
        <span>供应商 <b>{{ dash.ap.supplierCount }}</b> 户 · 合计 <b>{{ wan(dash.ap.supplierTotalCents) }}</b></span>
      </div>
      <div class="wb-btwo">
        <div>
          <div class="wb-btwo__ttl">按科目</div>
          <div class="wb-brows" data-fit="apDetail">
            <div class="wb-brow" v-for="x in tail(dash.ap.detail, fit.apDetail)" :key="x.code">
              <span class="wb-brow__nm"><i>{{ x.code }}</i>{{ x.name }}</span><span class="wb-brow__am">{{ money(x.cents) }}</span>
              <div class="wb-brow__bar" :data-pct="pct10(x.cents, maxAbs(dash.ap.detail))"><i></i></div>
            </div>
          </div>
        </div>
        <div>
          <div class="wb-btwo__ttl">按供应商（前 {{ fit.apSup }} 户）</div>
          <div class="wb-brows" data-fit="apSup">
            <div class="wb-brow" v-for="x in tail(dash.ap.suppliers, fit.apSup)" :key="x.name">
              <span class="wb-brow__nm">{{ x.name }}</span><span class="wb-brow__am">{{ money(x.cents) }}</span>
              <div class="wb-brow__bar" :data-pct="pct10(x.cents, maxAbs(dash.ap.suppliers))"><i></i></div>
            </div>
          </div>
        </div>
      </div>
    </article>

    <!-- 4 应交税费 -->
    <article class="wb-bcard s4">
      <header><h3>应交税费</h3><span class="wb-bcard__tag">2221 结构</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='tax'">展开</button></div></header>
      <div class="wb-bcard__val">{{ money(dash.tax.totalCents) }}<small>元（净）</small></div>
      <div class="wb-bcard__sub"><span v-for="x in tail(dash.tax.items, 3)" :key="x.code">{{ x.label }} <b>{{ wan(Math.abs(x.cents)) }}</b></span></div>
      <div class="wb-bprog">
        <i v-for="(x, i) in dash.tax.items" :key="x.code" :data-tone="i === 0 ? 'warn' : i === 1 ? 'ok' : null"
          :data-pct="pct10(x.cents, dash.tax.items.reduce((s, y) => s + Math.abs(y.cents), 0))"></i>
      </div>
      <div class="wb-brows" data-fit="tax">
        <div class="wb-brow" v-for="x in tail(dash.tax.items, fit.tax)" :key="x.code">
          <span class="wb-brow__nm"><i>{{ x.code }}</i>{{ x.label }}<em v-if="x.direction === 'credit'">贷</em></span>
          <span class="wb-brow__am">{{ money(Math.abs(x.cents)) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.cents, maxAbs(dash.tax.items))"><i></i></div>
        </div>
      </div>
    </article>

    <!-- 5 已承担税金 -->
    <article class="wb-bcard s4">
      <header><h3>已承担税金</h3><span class="wb-bcard__tag">开票代垫</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='burden'">展开</button></div></header>
      <template v-if="dash.burden.current">
        <div class="wb-bcard__val">{{ money(dash.burden.current.totalCents) }}<small>元 · 本期</small></div>
        <div class="wb-bcard__sub"><span>增值税 <b>{{ money(dash.burden.current.vatCents) }}</b></span><span>附加 <b>{{ money(dash.burden.current.surtaxCents) }}</b></span></div>
      </template>
      <template v-else>
        <div class="wb-bcard__val">{{ money(dash.burden.ytdTotalCents) }}<small>元 · 本年累计</small></div>
        <div class="wb-bcard__sub"><span data-tone="warn">本期无代垫税金</span><span>所示为本年累计</span></div>
      </template>
      <div class="wb-brows" data-fit="burden">
        <div class="wb-brow" v-for="x in tail(dash.burden.list, fit.burden)" :key="x.period">
          <span class="wb-brow__nm">{{ x.period }} 期<em v-if="x.vouchers && x.vouchers.length">凭证 {{ x.vouchers.join('、') }}</em></span>
          <span class="wb-brow__am">{{ money(x.totalCents) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.totalCents, maxAbs(dash.burden.list))"><i></i></div>
        </div>
        <div v-if="!dash.burden.list.length" class="wb-brow__empty">本年没有「应承担」税金凭证</div>
      </div>
      <div class="wb-bmore">本年累计 <b>{{ money(dash.burden.ytdTotalCents) }}</b>（增值税 {{ wan(dash.burden.ytdVatCents) }} + 附加 {{ wan(dash.burden.ytdSurtaxCents) }}）</div>
    </article>

    <!-- 6 预缴税金 -->
    <article class="wb-bcard s4">
      <header><h3>预缴税金</h3><span class="wb-bcard__tag">222113 预交增值税</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='prepay'">展开</button></div></header>
      <div class="wb-bcard__val">{{ money(dash.prepay.prepaidCents) }}<small>元 · 借方余额</small></div>
      <div class="wb-bcard__sub"><span>可抵减未交 <b>{{ money(dash.prepay.unpaidCents) }}</b></span>
        <span>占未交 <b>{{ pctText(dash.prepay.prepaidCents, dash.prepay.unpaidCents) }}</b></span></div>
      <div class="wb-bprog" :data-pct="pct10(prepayRate, 100)"><i data-tone="ok"></i></div>
      <div class="wb-brows" data-fit="prepay">
        <div class="wb-brow" v-for="x in tail([{n:'预交增值税',c:'222113',v:dash.prepay.prepaidCents},{n:'未交增值税',c:'222112',v:dash.prepay.unpaidCents}], fit.prepay)" :key="x.c">
          <span class="wb-brow__nm"><i>{{ x.c }}</i>{{ x.n }}</span><span class="wb-brow__am">{{ money(x.v) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.v, Math.max(Math.abs(dash.prepay.prepaidCents), Math.abs(dash.prepay.unpaidCents), 1))"><i></i></div>
        </div>
      </div>
    </article>

    <!-- 7 成本费用构成 -->
    <article class="wb-bcard s8">
      <header><h3>成本费用构成</h3><span class="wb-bcard__tag">5501 结算额 + 期间费用</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='cost'">展开全部</button></div></header>
      <div class="wb-bcard__val">{{ money(data.costTotal) }}<small>元 · 本期</small></div>
      <div class="wb-bcard__sub"><span>{{ (data.cost || []).length }} 个分组</span><span>最大项占比 <b>{{ pctText((data.cost || []).length ? data.cost[0].cents : 0, data.costTotal) }}</b></span></div>
      <div class="wb-brows" data-fit="cost">
        <div class="wb-brow" v-for="x in tail(data.cost, fit.cost)" :key="x.group">
          <span class="wb-brow__nm" :title="x.code || x.group">{{ x.group }}</span><span class="wb-brow__am">{{ money(x.cents) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.cents, maxAbs(data.cost))"><i></i></div>
        </div>
      </div>
    </article>

    <!-- 8 职工借款 -->
    <article class="wb-bcard s4">
      <header><h3>职工借款</h3><span class="wb-bcard__tag">122111</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='staff'">展开全部</button></div></header>
      <div class="wb-bcard__val">{{ money((data.cards || []).find(c => c.key === 'staffLoan') ? data.cards.find(c => c.key === 'staffLoan').cents : 0) }}<small>元</small></div>
      <div class="wb-bcard__sub"><span>欠款 <b>{{ (data.staffList || []).length }}</b> 人</span><span>辅助合计 <b>{{ wan((data.staffList || []).reduce((s, x) => s + Number(x.cents || 0), 0)) }}</b></span></div>
      <div class="wb-brows" data-fit="staff">
        <div class="wb-brow" v-for="(x, i) in tail(data.staffList, fit.staff)" :key="x.name">
          <span class="wb-brow__nm">{{ x.name }}</span><span class="wb-brow__am">{{ money(x.cents) }}</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.cents, maxAbs(data.staffList))"><i :data-tone="i === 0 ? 'warn' : null"></i></div>
        </div>
      </div>
    </article>

    <!-- 9 待认证进项 -->
    <article class="wb-bcard s4">
      <header><h3>待认证进项</h3><span class="wb-bcard__tag">222115 + 发票池</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='deduct'">展开</button></div></header>
      <div class="wb-bcard__val">{{ money(dash.deduct.accountCents) }}<small>元 · 账面</small></div>
      <div class="wb-bcard__sub"><span>全集团待抵扣 <b>{{ num(dash.deduct.pendingCount) }}</b> 张 / {{ wan(dash.deduct.pendingCents) }}</span></div>
      <div class="wb-brows">
        <div class="wb-brow">
          <span class="wb-brow__nm"><i>222115</i>待认证进项税额</span><span class="wb-brow__am">{{ money(dash.deduct.accountCents) }}</span>
          <div class="wb-brow__bar" data-pct="100"><i></i></div>
        </div>
        <div class="wb-brow__empty">发票池为全集团口径</div>
      </div>
    </article>

    <!-- 10 待办与风险 -->
    <article class="wb-bcard s4">
      <header><h3>待办与风险</h3><span class="wb-bcard__tag">异常 / 草稿 / 票据</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='fresh'">展开</button></div></header>
      <div class="wb-bcard__val">{{ num(dash.risk.exceptionCount) }}<small>项异常未闭环</small></div>
      <div class="wb-bcard__sub">
        <span data-tone="warn">异常 {{ dash.risk.exceptionCount }}</span>
        <span>草稿 {{ dash.risk.draftCount }} 待写</span>
        <span>待抵扣 {{ num(dash.risk.invoicePendingCount) }} 张</span>
      </div>
      <div class="wb-brows" data-fit="risk">
        <div class="wb-brow" v-for="x in tail([{n:'异常（未闭环）',v:dash.risk.exceptionCount},{n:'凭证草稿待写 NCC',v:dash.risk.draftCount},{n:'发票待抵扣',v:dash.risk.invoicePendingCount}], fit.risk)" :key="x.n">
          <span class="wb-brow__nm">{{ x.n }}</span><span class="wb-brow__am">{{ num(x.v) }} 项</span>
          <div class="wb-brow__bar" :data-pct="pct10(x.v, Math.max(dash.risk.exceptionCount, dash.risk.draftCount, dash.risk.invoicePendingCount, 1))"><i></i></div>
        </div>
      </div>
      <div class="wb-bmore">异常 / 草稿为全集团口径</div>
    </article>

    <!-- 11 口径与新鲜度 -->
    <article class="wb-bcard s4">
      <header><h3>口径与新鲜度</h3><span class="wb-bcard__tag">数据体检</span>
        <div class="wb-bcard__acts"><button type="button" @click="drill='fresh'">展开</button></div></header>
      <div class="wb-bcard__val wb-bcard__val--sm">{{ dash.freshness.period }}<small>{{ dash.freshness.prevPeriod ? '环比 ' + dash.freshness.prevPeriod : '无上期' }}</small></div>
      <div class="wb-bcard__sub"><span>余额截至 <b>{{ dash.freshness.asOf || '--' }}</b></span><span>科目 <b>{{ num(dash.freshness.subjectRows) }}</b> 行</span></div>
      <div class="wb-brows" data-fit="fresh">
        <div class="wb-brow" v-for="x in tail(freshRows, fit.fresh)" :key="x.key">
          <span class="wb-brow__nm" :title="x.title || null">{{ x.nm }}</span><span class="wb-brow__am" :data-tone="x.tone">{{ x.am }}</span>
        </div>
      </div>
    </article>
  </div>

  <!-- 浮层：完整明细（不跳页、不挤压栅格） -->
  <div v-if="drillModel" class="wb-bmask" @click.self="closeDrill">
    <section class="wb-bmodal" role="dialog" aria-modal="true">
      <header>
        <h3>{{ drillModel.title }}</h3><span class="wb-bcard__tag">{{ drillModel.code }}</span>
        <button type="button" class="wb-bmodal__x" @click="closeDrill" aria-label="关闭">×</button>
      </header>
      <div class="wb-bmodal__body" :data-cols="drillModel.tables.length > 1 ? 2 : 1">
        <table v-for="(t, i) in drillModel.tables" :key="i" class="wb-btable">
          <thead><tr><th v-for="(h, j) in t.head" :key="j" :data-align="t.align[j] || 'left'">{{ h }}</th></tr></thead>
          <tbody>
            <tr v-for="(r, k) in t.rows" :key="k">
              <td v-for="(c, j) in r" :key="j" :data-align="t.align[j] || 'left'">{{ c }}</td>
            </tr>
            <tr v-if="!t.rows.length"><td :colspan="t.head.length" class="wb-btable__empty">无数据</td></tr>
            <tr v-if="t.foot" class="wb-btable__foot"><td v-for="(c, j) in t.foot" :key="j" :data-align="t.align[j] || 'left'">{{ c }}</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>`,
};
