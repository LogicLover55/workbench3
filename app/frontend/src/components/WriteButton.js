// 写操作按钮：并行期（只读）写按钮一律 disabled，悬停提示写权归属；点击不发请求
//   P5：只读时旁边多一个"演练"按钮——打开网关 dry-run 预览（将要发送的报文与校验结果，演练·未发送），只发 GET
import { computed } from '../vue.js';
import { app, writeInfo } from '../stores/app.js';

export default {
  name: 'WriteButton',
  props: {
    label: { type: String, required: true },
    primary: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    busy: { type: Boolean, default: false },
    previewable: { type: Boolean, default: true },
  },
  emits: ['click', 'preview'],
  setup(props, { emit }) {
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint);
    const off = computed(() => ro.value || props.disabled || props.busy);
    const onClick = () => { if (off.value) return; emit('click'); };
    const ui = computed(() => (app.labels && app.labels.ui) || {});
    const dryLabel = computed(() => ui.value.dryRunLabel || '');
    const dryNote = computed(() => ui.value.dryRunNote || '');
    const onPreview = () => emit('preview');
    return { ro, hint, off, onClick, dryLabel, dryNote, onPreview };
  },
  template: `<span class="wb-write" :data-readonly="ro ? '1' : null" :title="ro ? hint : null">
    <button type="button" class="wb-btn" data-write="1" :data-variant="primary ? 'primary' : null"
      :disabled="off" :aria-disabled="off ? 'true' : 'false'" @click="onClick">{{ label }}</button>
    <button v-if="ro && previewable && dryLabel" type="button" class="wb-btn wb-btn--dry" data-preview="1" :title="dryNote" :aria-label="label + ' ' + dryLabel" @click="onPreview">{{ dryLabel }}</button>
  </span>`,
};
