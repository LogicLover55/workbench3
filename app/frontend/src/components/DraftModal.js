// 凭证草稿弹窗（2026-12-08；2026-12-08 二次改版：按 2.1 版式做「一屏看全」）
//   头部只留草稿号/状态/账簿期间/借贷合计；关联单据默认收成一行（13 单时展开会吃掉半屏）；
//   分录表、辅助核算、校验、动作按钮全部交给 VoucherEditor（抽屉里也是同一个组件，样式统一）。
//   边界：写入 NCC 由 VoucherEditor 派 wb:write-draft 事件，页面层走既有确认框 + 网关；本组件不直接发写请求。
import { ref, watch, computed } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError } from '../stores/app.js';
import { pick } from '../lib/pick.js';
import { codeText } from '../lib/labels.js';
import { app } from '../stores/app.js';
import Money from './Money.js';
import StatusBadge from './StatusBadge.js';
import VoucherEditor from './VoucherEditor.js';
import PageState from './PageState.js';

const yuanOf = c => (Number(c || 0) / 100).toFixed(2);

export default {
  name: 'DraftModal',
  components: { Money, StatusBadge, VoucherEditor, PageState },
  props: {
    draftId: { type: [String, Number], required: true },
    onClose: { type: Function, default: null },
  },
  setup(props) {
    const st = ref({ loading: true, error: '', draft: null });
    const docsOpen = ref(false);
    let seq = 0;

    async function load() {
      const my = ++seq;
      st.value = { loading: true, error: '', draft: null };
      try {
        const d = await api.vouchers.draft(props.draftId);
        if (my !== seq) return;
        st.value = { loading: false, error: '', draft: d || null };
      } catch (e) {
        if (my === seq) st.value = { loading: false, error: friendlyError(e), draft: null };
      }
    }
    watch(() => props.draftId, load, { immediate: true });

    const d = computed(() => st.value.draft || {});
    const docs = computed(() => (d.value.docs || []).filter(Boolean));
    const docsHead = computed(() => {
      const list = docs.value;
      if (!list.length) return '';
      const x = list[0];
      return `${pick(x, 'docNo', 'doc_no') || ''} · ${pick(x, 'applicant') || ''} · ${yuanOf(pick(x, 'amountCents', 'amount_cents'))}` + (list.length > 1 ? ` 等 ${list.length} 张` : '');
    });

    function close() { if (props.onClose) props.onClose(); }
    const bookText = v => codeText(app.labels, v) || v || '';
    function onKey(e) {
      if (e.key !== 'Escape') return;
      // 科目面板开着时，Esc 只关面板（编辑器自己处理），别把整个弹窗关掉
      if (document.querySelector('.wb-vd__panel')) return;
      e.stopPropagation(); close();
    }
    /** 页面层写入成功后广播：本弹窗按最新数据重取（状态/NCC 号会变） */
    function onWriteDone(e) {
      const k = e && e.detail && e.detail.key;
      if (k === 'vouchers.writeDraft') load();
    }

    return { st, d, docs, docsOpen, docsHead, load, close, onKey, onWriteDone, yuanOf, pick, bookText };
  },
  mounted() {
    document.addEventListener('keydown', this.onKey, true);
    window.addEventListener('wb:write-done', this.onWriteDone);
  },
  unmounted() {
    document.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('wb:write-done', this.onWriteDone);
  },
  template: `<div class="wb-dmodal" role="dialog" aria-modal="true" aria-label="凭证草稿">
    <div class="wb-dmodal__mask" @click="close"></div>
    <div class="wb-dmodal__card">
      <div class="wb-dmodal__head">
        <span class="wb-dmodal__title">凭证草稿{{ pick(d, 'draftNo', 'draft_no') ? ' · ' + pick(d, 'draftNo', 'draft_no') : '' }}</span>
        <StatusBadge v-if="pick(d, 'status')" kind="draft" :code="pick(d, 'status')" />
        <span class="wb-dmodal__meta">
          {{ pick(d, 'book') ? bookText(pick(d, 'book')) + ' · ' : '' }}{{ pick(d, 'period') || '' }}
        </span>
        <span class="wb-dmodal__amt">
          借 <Money :cents="pick(d, 'totalDebitCents', 'total_debit_cents')" side="dr" />
          <span class="wb-dmodal__sep">/</span>
          贷 <Money :cents="pick(d, 'totalCreditCents', 'total_credit_cents')" side="cr" />
        </span>
        <button type="button" class="wb-src__x" aria-label="关闭" @click="close">×</button>
      </div>

      <div class="wb-dmodal__body">
        <PageState v-if="st.loading" state="loading" />
        <PageState v-else-if="st.error" state="error" :message="st.error" />
        <template v-else>
          <div class="wb-dmodal__line">
            <p v-if="pick(d, 'nccVanishedAt', 'ncc_vanished_at')" class="wb-dmodal__warn">
              原写入 {{ pick(d, 'nccNum', 'ncc_num') || '（未知号）' }} 已在 NCC 删除，草稿可重写
              <span v-if="pick(d, 'nccVanishNote', 'ncc_vanish_note')">：{{ pick(d, 'nccVanishNote', 'ncc_vanish_note') }}</span>
            </p>
            <p v-else-if="pick(d, 'nccNum', 'ncc_num')" class="wb-dmodal__ok">已写入 NCC：{{ pick(d, 'nccNum', 'ncc_num') }}</p>
            <button v-if="docs.length" type="button" class="wb-dmodal__toggle" @click="docsOpen = !docsOpen">
              关联单据 {{ docs.length }} 张 · {{ docsHead }} <span class="wb-dmodal__caret">{{ docsOpen ? '▴' : '▾' }}</span>
            </button>
          </div>
          <div v-if="docsOpen && docs.length" class="wb-dmodal__docs">
            <span v-for="x in docs" :key="pick(x, 'id')" class="wb-dmodal__chip" :title="pick(x, 'title') || ''">
              {{ pick(x, 'docNo', 'doc_no') }} · {{ pick(x, 'applicant') || '' }} · {{ yuanOf(pick(x, 'amountCents', 'amount_cents')) }}
            </span>
          </div>

          <VoucherEditor :draft="d" :on-saved="load" />
        </template>
      </div>
    </div>
  </div>`,
};
