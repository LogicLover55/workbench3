// 单据详情里的「凭证草稿」区块（2026-12-08）
//   背景：生成草稿后状态变 waiting_ncc_entry，但单据详情只走 /api/v3/docs/:id/chain，
//   该接口只返回真实 NCC 凭证（v3_oa_voucher_relation_active），草稿表根本没进去，
//   导致「生成完草稿在详情里看不见，必须切到 NCC 凭证 → 凭证草稿页签找」。
//   本组件用 /api/vouchers/drafts?oaId=（含合并草稿的从单，后端 json_each(oa_ids) 展开）补上这一段。
//   2026-12-08 用户第 2 条：「打开草稿」直接弹窗看全貌，不再跳 NCC 凭证模块（侧边栏已被滥用）。
//   边界：这里只读 + 弹窗内编辑（编辑走 VoucherEditor 既有接口），写入 NCC 仍在凭证页走确认框。
import { ref, watch, onMounted, onUnmounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError, toast } from '../stores/app.js';
import { navigate } from '../router.js';
import { pick } from '../lib/pick.js';
import Money from './Money.js';
import StatusBadge from './StatusBadge.js';
import VoucherPreview from './VoucherPreview.js';
import DraftModal from './DraftModal.js';
import PageState from './PageState.js';

const centsOf = (d, ...keys) => { const v = pick(d, ...keys); return v == null ? null : Number(v); };
const diffOf = d => {
  const dr = centsOf(d, 'totalDebitCents', 'total_debit_cents') || 0;
  const cr = centsOf(d, 'totalCreditCents', 'total_credit_cents') || 0;
  return dr - cr;
};
const yuanOf = c => (Number(c || 0) / 100).toFixed(2);

export default {
  name: 'VoucherDrafts',
  components: { Money, StatusBadge, VoucherPreview, DraftModal, PageState },
  props: {
    oaId: { type: [String, Number], required: true },
    // 外部数据版本号：抽屉重新取数 / 生成草稿成功后 +1，用来强制重新拉草稿列表
    //（oaId 没变时 watch 不会触发，不加这个生成完区块还是空的）
    stamp: { type: [String, Number], default: null },
  },
  setup(props) {
    const st = ref({ loading: true, error: '', items: [] });
    const openId = ref(null);
    const linesOf = ref({});
    const modalId = ref(null);
    let seq = 0;

    async function load() {
      const my = ++seq;
      st.value = { loading: true, error: '', items: [] };
      openId.value = null;
      try {
        const r = await api.vouchers.draftsOfDoc(props.oaId);
        if (my !== seq) return;
        const items = (r && (r.items || r.data)) || [];
        st.value = { loading: false, error: '', items: Array.isArray(items) ? items : [] };
      } catch (e) {
        if (my === seq) st.value = { loading: false, error: friendlyError(e), items: [] };
      }
    }
    watch([() => props.oaId, () => props.stamp], load, { immediate: true });

    /** 展开分录：懒加载 /api/vouchers/drafts/:id，避免详情一次拉全量分录 */
    async function toggle(d) {
      const id = pick(d, 'id');
      if (openId.value === id) { openId.value = null; return; }
      openId.value = id;
      if (linesOf.value[id]) return;
      try {
        const v = await api.vouchers.draft(id);
        linesOf.value = { ...linesOf.value, [id]: (v && (v.lines || v.entries)) || [] };
      } catch (e) { toast(friendlyError(e), 'danger'); }
    }
    /** 打开草稿：就地弹窗（不再跳 NCC 凭证模块） */
    const openDraft = d => { modalId.value = pick(d, 'id'); };
    const closeModal = () => { modalId.value = null; load(); };
    /** 还没有草稿：直接去「待生成」找这张单据 */
    const goGenerate = () => navigate('vouchers', { tab: 'pending' });

    // 抽屉底部「打开草稿」按钮（_page.js 的 rowActions）通过 window 事件找过来：
    //   那个按钮在页面层，拿不到本组件的弹窗状态，用事件解耦比逐层传 ref 干净。
    function onOpenEvent(e) {
      const oa = e && e.detail && e.detail.oaId;
      if (oa == null || String(oa) !== String(props.oaId)) return;
      const first = (st.value.items || [])[0];
      if (first) modalId.value = pick(first, 'id');
    }
    onMounted(() => window.addEventListener('wb:open-draft', onOpenEvent));
    onUnmounted(() => window.removeEventListener('wb:open-draft', onOpenEvent));

    return { st, openId, linesOf, modalId, load, toggle, openDraft, closeModal, goGenerate, diffOf, yuanOf, pick };
  },
  template: `<div class="wb-drafts">
    <PageState v-if="st.loading" state="loading" />
    <PageState v-else-if="st.error" state="error" :message="st.error" />
    <template v-else>
      <div v-for="d in st.items" :key="pick(d, 'id')" class="wb-drafts__item">
        <div class="wb-drafts__row">
          <span class="wb-drafts__no">{{ pick(d, 'draftNo', 'draft_no') }}</span>
          <StatusBadge kind="draft" :code="pick(d, 'status')" />
          <span class="wb-drafts__meta">{{ pick(d, 'period') }}</span>
          <span class="wb-drafts__amt">
            借 <Money :cents="pick(d, 'totalDebitCents', 'total_debit_cents')" side="dr" />
            <span class="wb-drafts__sep">/</span>
            贷 <Money :cents="pick(d, 'totalCreditCents', 'total_credit_cents')" side="cr" />
          </span>
          <span class="wb-drafts__diff" :data-tone="diffOf(d) ? 'danger' : 'ok'">差额 {{ yuanOf(diffOf(d)) }}</span>
        </div>
        <p v-if="pick(d, 'nccVanishedAt', 'ncc_vanished_at')" class="wb-drafts__warn">
          原写入 {{ pick(d, 'nccNum', 'ncc_num') || '（未知号）' }} 已在 NCC 删除，草稿可重写
          <span v-if="pick(d, 'nccVanishNote', 'ncc_vanish_note')">：{{ pick(d, 'nccVanishNote', 'ncc_vanish_note') }}</span>
        </p>
        <p v-else-if="pick(d, 'nccNum', 'ncc_num')" class="wb-drafts__ok">已写入 NCC：{{ pick(d, 'nccNum', 'ncc_num') }}</p>
        <div class="wb-drafts__acts">
          <button type="button" class="wb-btn" data-variant="primary" @click="openDraft(d)">打开草稿</button>
          <button type="button" class="wb-btn" @click="toggle(d)">{{ openId === pick(d, 'id') ? '收起分录' : '展开分录' }}</button>
        </div>
        <VoucherPreview v-if="openId === pick(d, 'id') && linesOf[pick(d, 'id')]" :lines="linesOf[pick(d, 'id')]" />
        <PageState v-else-if="openId === pick(d, 'id')" state="loading" />
      </div>
      <div v-if="!st.items.length" class="wb-drafts__empty">
        <p>该单据还没有生成凭证草稿，闭环卡在 NCC 段。</p>
        <button type="button" class="wb-btn" @click="goGenerate">去「待生成」处理</button>
      </div>
    </template>
    <DraftModal v-if="modalId != null" :draft-id="modalId" :on-close="closeModal" />
  </div>`,
};
