// 写操作确认面板（替代原生 confirm）：并行期确认按钮禁用并提示写权归属；
// 2026-12-02 外部写网关接通后，非并行期会真正发出请求（经 P5 网关），此处文案同步更新，
// 不能再说"不会发出请求"——那会误导用户以为点击是安全的。
import { computed } from '../vue.js';
import { writeInfo } from '../stores/app.js';
import WriteButton from './WriteButton.js';

export default {
  name: 'ConfirmPanel',
  components: { WriteButton },
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: '' },
    actionLabel: { type: String, default: '' },
    targets: { type: Array, default: () => [] },
    busy: { type: Boolean, default: false },
    /** 2026-12-03：动作级说明。默认文案针对"外部写"（连 NCC/易税/OA）；本地重算/运维动作
     *  （sync.recalc、settings.refreshNcc）不连外部系统，由调用方传自己的说明，避免误导。 */
    note: { type: String, default: '' },
    /** 2026-12-21 F8：确认框先写清「会影响什么、能不能撤销」 */
    impact: { type: String, default: '' },
    undo: { type: String, default: '' },
  },
  emits: ['confirm', 'cancel'],
  setup(props) {
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint);
    const impactText = computed(() => props.impact || (props.targets.length
      ? `共 ${props.targets.length} 条记录，确认后立即生效`
      : '本次操作涉及的记录，确认后立即生效'));
    const undoText = computed(() => props.undo || '本地操作可在操作记录查看改前值；外部写入不会自动撤销');
    return { ro, hint, impactText, undoText };
  },
  template: `<div v-if="open" class="wb-confirm" role="alertdialog" aria-modal="true" :aria-label="title" @keydown.esc.stop.prevent="!busy && $emit('cancel')">
    <div class="wb-confirm__box">
      <h3 class="wb-confirm__title">{{ title }}</h3>
      <p class="wb-confirm__impact"><b>会影响：</b>{{ impactText }}</p>
      <p class="wb-confirm__impact"><b>能不能撤销：</b>{{ undoText }}</p>
      <p v-if="ro" class="wb-confirm__ro">{{ hint }}，点确认也不会提交。</p>
      <p v-else class="wb-confirm__live">{{ note || '确认后写入外部系统，并自动核对写入结果。' }}</p>
      <ul v-if="targets.length" class="wb-confirm__list">
        <li v-for="(t, i) in targets.slice(0, 8)" :key="i">{{ t }}</li>
        <li v-if="targets.length > 8">…共 {{ targets.length }} 条</li>
      </ul>
      <!-- 2026-12-03：调用方自定义补充区（如「立即同步」的数据源勾选），无内容时不占位 -->
      <slot name="extra" />
      <div class="wb-confirm__actions">
        <button type="button" class="wb-btn" :disabled="busy" @click="$emit('cancel')">取消</button>
        <WriteButton :label="actionLabel" primary :busy="busy" :previewable="false" @click="$emit('confirm')" />
      </div>
    </div>
  </div>`,
};
