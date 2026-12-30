// 委托付款、转账暂存和凭证预演共用弹层。具体金额、日期、预演及写入仍由调用页处理。
export default {
  name: 'BatchConfirm',
  props: {
    title: { type: String, required: true },
    actionLabel: { type: String, required: true },
    busyLabel: { type: String, default: '执行中…' },
    busy: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
  },
  emits: ['confirm', 'cancel'],
  setup(props, { emit }) {
    const cancel = () => { if (!props.busy) emit('cancel'); };
    const confirm = () => { if (!props.busy && !props.disabled) emit('confirm'); };
    return { cancel, confirm };
  },
  template: `<div class="wb-ep-mask" @click.self="cancel">
    <div class="wb-ep-modal" role="alertdialog" aria-modal="true" :aria-label="title" data-size="narrow" @keydown.esc.stop.prevent="cancel">
      <div class="wb-ep-modal__head"><span class="wb-ep-modal__title">{{ title }}</span></div>
      <div class="wb-ep-modal__body"><slot /></div>
      <div class="wb-ep-modal__foot">
        <span class="wb-ep-modal__grow"></span>
        <button type="button" class="wb-btn" :disabled="busy" @click="cancel">取消</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="busy || disabled" @click="confirm">{{ busy ? busyLabel : actionLabel }}</button>
      </div>
    </div>
  </div>`,
};
