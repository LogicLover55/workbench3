// 金额：整数分 → 元；等宽数字、右对齐；借(dr)/贷(cr)与负数通过 data-* 交给主题着色
import { computed } from '../vue.js';
import { yuan, signOf } from '../lib/format.js';

export default {
  name: 'Money',
  props: {
    cents: { type: [Number, String], default: null },
    side: { type: String, default: '' },
    empty: { type: String, default: '--' },
  },
  setup(props) {
    const text = computed(() => yuan(props.cents, props.empty));
    const sign = computed(() => signOf(props.cents));
    return { text, sign };
  },
  template: `<span class="wb-money" :data-sign="sign" :data-side="side || null">{{ text }}</span>`,
};
