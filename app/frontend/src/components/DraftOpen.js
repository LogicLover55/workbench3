// 凭证草稿页签的抽屉里只放一个入口（2026-12-08）
//   原因：分录表现在是 2.1 版式的 10 列（科目/科目名称/摘要/金额/人员/客商/现金流/操作），
//   540px 的抽屉装不下只能横向裁切。编辑一律在 DraftModal 里做（90vh 居中），
//   抽屉只留「打开草稿」和草稿信息，避免同一条分录在两处用两种宽度显示。
import { ref } from '../vue.js';
import DraftModal from './DraftModal.js';

export default {
  name: 'DraftOpen',
  components: { DraftModal },
  props: { draftId: { type: [String, Number], required: true } },
  setup() {
    const open = ref(false);
    return { open };
  },
  template: `<div class="wb-draftopen">
    <button type="button" class="wb-btn" data-variant="primary" @click="open = true">打开草稿（弹窗）</button>
    <DraftModal v-if="open" :draft-id="draftId" :on-close="() => (open = false)" />
  </div>`,
};
