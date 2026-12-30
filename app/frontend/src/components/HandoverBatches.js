// 发票中心 · 移交批次（2026-12-10）：按批次列账，点批次行展开该批次逐票明细。
//
// 为什么单独做组件：2.1→3.0 切换时人工层表 invoice_handover 没跟着搬，这批（H20261201-1，
// 214 张，2026-12-01 移交税务会计）在 3.0 里是后来用 tools/migrate_handover_from_21.js
// 从 workbench2/db/wb21.db 补录的。原来「移交批次」tab 只是一个平表格，只有票数和金额合计，
// 看不到批内到底交了哪几张——税务会计拿清单来对账时没法核。
//
// 取数：批次清单走 GET /api/invoices/handover/batches（已有）；明细按需
// GET /api/invoices/handover/batches/:batchNo（本次新增），点开才拉，拉过就缓存。
// 认证状态永远由易税 operate_status 推导（20/25），本组件只显示，不改任何数据。
// 2026-12-18：与待发转账/资金计划同一套表格骨架（.wb-table-wrap / .wb-table-scroll /
// .wb-ep-expandcell + .wb-ep-panel），不再用红左边框的 .wb-card 裸表格。
import { reactive, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, toast } from '../stores/app.js';
import { resolveLabel, sellerText } from '../lib/labels.js';

const money = (c) => (c == null ? '--' : (Number(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

export default {
  name: 'HandoverBatches',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  setup(props) {
    const st = reactive({ detail: {}, loading: {}, error: {} });

    const batches = computed(() => (props.data && Array.isArray(props.data.items) ? props.data.items : []));
    const isOpen = no => st.detail[no] !== undefined;

    async function toggle(no) {
      if (isOpen(no)) { delete st.detail[no]; return; }
      st.loading[no] = true; st.error[no] = '';
      try {
        st.detail[no] = await api.invoices.handoverBatchDetail(no, props.ctx || {});
      } catch (e) {
        st.error[no] = e && e.message ? e.message : String(e);
        toast('批次明细加载失败：' + st.error[no], 'danger');
      } finally { st.loading[no] = false; }
    }

    const typeLabel = c => resolveLabel(app.labels, 'invoiceType', c).label;
    // 认证状态文案一律走字典（/api/meta/labels 的 yishui），不在前端写死中文
    const ysLabel = code => resolveLabel(app.labels, 'yishui', code).label;
    // 销方：2.1 数据里铁路/航空/通行费票的 seller_name 存的是「空」字面量，
    // 沿用台账口径——有乘车人就显示「乘车人+车票」，形式发票显示「无销方（形式发票）」，其余 --
    const sellerOf = (r) => {
      const v = (r.sellerName || '').trim();
      if (v && v !== '空') return v;
      const t = sellerText(app.labels, r);
      if (t && t !== '--' && t !== '空') return t;
      return r.passenger ? r.passenger + '车票' : '--';
    };

    // 同一批次里可能同时有已认证/未认证的票（税务会计分批认证），批次头上只显示汇总
    const headOf = no => st.detail[no] || null;

    watch(() => props.data, () => { st.detail = {}; st.error = {}; }, { deep: false });

    return { st, batches, isOpen, toggle, money, typeLabel, ysLabel, sellerOf, headOf };
  },
  template: `<div class="wb-ep-page" data-view="invoice-handover-batches">
  <div v-if="!batches.length" class="wb-ep-note">还没有任何移交批次</div>

  <div v-else class="wb-table-wrap">
    <div class="wb-table-tools">
      <span class="wb-table-count">共 {{ batches.length }} 批</span>
    </div>
    <div class="wb-table-scroll wb-ep-scroll">
      <table class="wb-table wb-ep-docs">
        <thead>
          <tr><th class="wb-ep-c-open"></th><th>批次</th><th class="wb-ep-c-time">移交时间</th><th class="wb-ep-c-rows wb-ep-r">张数</th>
            <th class="wb-ep-c-avail wb-ep-r">认证进度</th>
            <th class="wb-ep-c-amt wb-ep-r">税额</th><th class="wb-ep-c-amt wb-ep-r">价税合计</th><th class="wb-ep-c-note">备注</th></tr>
        </thead>
        <tbody>
          <template v-for="b in batches" :key="b.batch_no">
            <tr class="wb-row wb-ep-docrow" :data-open="isOpen(b.batch_no) ? '1' : null" @click="toggle(b.batch_no)">
              <td class="wb-ep-c-open"><span class="wb-ep-caret" :data-open="isOpen(b.batch_no) ? '1' : null"></span></td>
              <td class="wb-ep-docno">{{ b.batch_no }}</td>
              <td>{{ b.handed_at || '--' }}</td>
              <td class="wb-ep-r wb-mono">{{ b.count }}</td>
              <td class="wb-ep-r">
                <span v-if="b.certified_count == null" class="wb-ep-muted">--</span>
                <span v-else-if="b.certified_count >= b.count" class="wb-ep-ok">{{ b.certified_count }} 张</span>
                <span v-else class="wb-ep-warn">{{ b.certified_count }} / {{ b.count }}</span>
              </td>
              <td class="wb-money wb-ep-r">¥{{ money(b.tax_cents) }}</td>
              <td class="wb-money wb-ep-r">¥{{ money(b.total_cents) }}</td>
              <td class="wb-ep-muted">{{ b.note || '' }}</td>
            </tr>
            <tr v-if="isOpen(b.batch_no)" :key="b.batch_no + '-detail'">
              <td colspan="8" class="wb-ep-expandcell">
                <div class="wb-ep-panel">
                  <div class="wb-ep-panel__bar">
                    <span class="wb-ep-panel__title">批次 {{ b.batch_no }} 明细</span>
                    <span class="wb-ep-muted">移交人 {{ (headOf(b.batch_no) || {}).handed_by || '--' }}</span>
                    <span class="wb-ep-muted">· 本账簿可见 <b>{{ (headOf(b.batch_no) || {}).count || 0 }}</b> 张（批次共 {{ (headOf(b.batch_no) || {}).batchCount || b.count }} 张）</span>
                    <span class="wb-ep-muted">· 认证 <b>{{ (headOf(b.batch_no) || {}).certifiedCount || 0 }}</b> / {{ (headOf(b.batch_no) || {}).count || 0 }} 张</span>
                    <span class="wb-ep-grow"></span>
                    <span class="wb-ep-total">合计 ¥{{ money((headOf(b.batch_no) || {}).totalCents) }}</span>
                  </div>
                  <p v-if="st.loading[b.batch_no]" class="wb-ep-panel__empty">加载中…</p>
                  <p v-else-if="st.error[b.batch_no]" class="wb-ep-panel__empty wb-ep-block">{{ st.error[b.batch_no] }}</p>
                  <div v-else class="wb-ep-panel__scroll">
                    <table class="wb-table wb-ep-rows wb-ep-rows--handover">
                      <thead>
                        <tr><th class="wb-ep-c-idx wb-ep-r">#</th><th class="wb-ep-c-inv">发票号</th><th class="wb-ep-c-date">开票日期</th><th class="wb-ep-c-type">票种</th><th class="wb-ep-c-seller">销方</th>
                          <th class="wb-ep-c-money wb-ep-r">金额</th><th class="wb-ep-c-tax wb-ep-r">税额</th>
                          <th class="wb-ep-c-total wb-ep-r">价税合计</th><th class="wb-ep-c-deduct wb-ep-r">抵扣额</th>
                          <th class="wb-ep-c-state">易税状态</th><th class="wb-ep-c-project">项目</th><th class="wb-ep-c-voucher">凭证号</th></tr>
                      </thead>
                      <tbody>
                        <tr v-for="(it, i) in ((headOf(b.batch_no) || {}).items || [])" :key="it.id">
                          <td class="wb-ep-r wb-ep-muted">{{ i + 1 }}</td>
                          <td>{{ it.invoiceNo }}</td>
                          <td>{{ it.invoiceDate || '--' }}</td>
                          <td>{{ typeLabel(it.invoiceType) }}</td>
                          <td class="wb-ep-c-seller">{{ sellerOf(it) }}</td>
                          <td class="wb-money wb-ep-r">¥{{ money(it.amountCents) }}</td>
                          <td class="wb-money wb-ep-r">¥{{ money(it.taxCents) }}</td>
                          <td class="wb-money wb-ep-r">¥{{ money(it.totalCents) }}</td>
                          <td class="wb-money wb-ep-r">{{ it.deductibleCents == null ? '--' : '¥' + money(it.deductibleCents) }}</td>
                          <td>
                            <span v-if="it.certified" class="wb-ep-ok">{{ ysLabel(it.ysStatus) }}</span>
                            <span v-else class="wb-ep-muted">{{ ysLabel(it.ysStatus) }}</span>
                          </td>
                          <td class="wb-ep-c-project" :title="it.projectName || it.bookName || ''">{{ it.projectName || it.bookName || '--' }}</td>
                          <td class="wb-ep-c-voucher wb-ep-muted">{{ it.voucherText || '--' }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </div>
</div>`,
};
