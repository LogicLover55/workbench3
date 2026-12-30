// 通用详情区：按 sections 描述渲染（只渲染文本与组件，禁止 HTML）
import KeyValue from './KeyValue.js';
import StatusSteps from './StatusSteps.js';
import StatusBadge from './StatusBadge.js';
import FlagList from './FlagList.js';
import VoucherPreview from './VoucherPreview.js';
import VoucherEditor from './VoucherEditor.js';
import DraftOpen from './DraftOpen.js';
import VoucherDrafts from './VoucherDrafts.js';
import PageState from './PageState.js';
import DocChain from './DocChain.js';
import DocInfo from './DocInfo.js';
import { dateText } from '../lib/format.js';
import { autoColumns } from '../lib/pick.js';
import { fieldName } from '../lib/labels.js';
import { app } from '../stores/app.js';
import { defineAsyncComponent } from '../vue.js';

export default {
  name: 'DetailBody',
  components: { KeyValue, StatusSteps, StatusBadge, FlagList, VoucherPreview, VoucherEditor, VoucherDrafts, DraftOpen, PageState, DocChain, DocInfo, DataTable: defineAsyncComponent(() => import('./DataTable.js')) },
  props: { sections: { type: Array, default: () => [] } },
  setup() { return { dt: s => dateText(s), cols: s => (s.columns && s.columns.length ? s.columns : autoColumns(s.rows || [], 10, k => fieldName(app.labels, k))) }; },
  template: `<div class="wb-detail">
    <section v-for="(s, i) in sections" :key="i" class="wb-detail__sec" :data-type="s.type">
      <p v-if="s.title" class="wb-sec">{{ s.title }}</p>
      <DocInfo v-if="s.type === 'docInfo'" :oa-id="s.oaId" />
      <DocChain v-else-if="s.type === 'chain'" :oa-id="s.oaId" />
      <StatusSteps v-else-if="s.type === 'steps'" :steps="s.steps" />
      <div v-else-if="s.type === 'badges'" class="wb-badges"><StatusBadge v-for="(b, j) in s.items" :key="j" :kind="b.kind" :code="b.code" :label="b.label || null" /></div>
      <FlagList v-else-if="s.type === 'flags'" :codes="s.codes" />
      <KeyValue v-else-if="s.type === 'kv'" :data="s.data" :exclude="s.exclude || []" :names="s.names || {}" />
      <VoucherPreview v-else-if="s.type === 'voucher'" :lines="s.lines" />
      <!-- 2026-12-03 第 2 批：草稿可编辑（分录增删改、选科目、保存/作废/绑定） -->
      <VoucherEditor v-else-if="s.type === 'voucherEdit'" :draft="s.draft" :on-saved="s.onSaved || null" />
      <!-- 2026-12-08：抽屉装不下 10 列分录，草稿编辑统一改到弹窗 -->
      <DraftOpen v-else-if="s.type === 'draftOpen'" :draft-id="s.draftId" />
      <!-- 2026-12-08：单据详情里的凭证草稿区块（生成后不必再切到凭证草稿页签找） -->
      <VoucherDrafts v-else-if="s.type === 'drafts'" :oa-id="s.oaId" :stamp="s.stamp != null ? s.stamp : null" />
      <DataTable v-else-if="s.type === 'table'" :rows="s.rows || []" :columns="cols(s)" :table-id="s.id || ''" :page-size="50" dense />
      <ol v-else-if="s.type === 'events'" class="wb-events"><li v-for="(ev, j) in s.items" :key="j"><span class="wb-events__at">{{ dt(ev.at) }}</span> <span class="wb-events__label">{{ ev.label }}</span> <span class="wb-events__detail">{{ ev.detail }}</span></li></ol>
      <p v-else-if="s.type === 'text'" class="wb-detail__text">{{ s.text }}</p>
      <PageState v-else-if="s.type === 'state'" :state="s.state" :message="s.message || ''" />
    </section>
  </div>`,
};
