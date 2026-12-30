// 4 段进度条（OA · NCC · 易税 · 回写）：每段 data-state，颜色/形状由主题决定
import { computed } from '../vue.js';

const NAMES = { oa: 'OA', ncc: 'NCC', yishui: '易税', writeback: '回写' };
const STATE = { done: '已完成', current: '进行中', todo: '未到', blocked: '阻断', skip: '不适用', unknown: '不明' };
// 2026-12-09：段名带符号，与 2.1 vouchers.html#chainCell 一致（✓ 完成 / ○ 待做 / — 不适用）。
//   此前只有色条 + 段名，"没做"和"不适用"在灰度下几乎分不出（用户：看不出卡在哪）。
const MARK = { done: '✓', current: '○', todo: '○', blocked: '✕', skip: '—', unknown: '?' };

export default {
  name: 'StatusSteps',
  props: {
    steps: { type: Array, default: () => [] },
    compact: { type: Boolean, default: false },
  },
  setup(props) {
    // 段名优先用调用方给的（转账链路是 6 段：候选/已发起/OA暂存/OA提交/凭证/NCC，不能套 4 段的固定名）
    const list = computed(() => (props.steps || []).map(s => ({ ...s, name: s.name || NAMES[s.key] || s.key, mark: MARK[s.state] || '', stateText: STATE[s.state] || s.state })));
    const aria = computed(() => list.value.map(s => s.name + '：' + s.stateText).join('，'));
    return { list, aria };
  },
  template: `<ol class="wb-steps" :data-compact="compact ? '1' : null" :aria-label="aria" :title="aria">
    <li v-for="s in list" :key="s.key" class="wb-step" :data-step="s.key" :data-state="s.state">
      <span class="wb-step__bar" aria-hidden="true"></span>
      <span v-if="!compact" class="wb-step__label"><span class="wb-step__mark" aria-hidden="true">{{ s.mark }}</span>{{ s.name }}</span>
    </li>
  </ol>`,
};
