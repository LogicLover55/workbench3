// 数据新鲜度提示：超过 hours（默认 12）小时未同步，或取不到同步时间，即显示
import { computed } from '../vue.js';
import { isStale, hoursSince, dateText } from '../lib/format.js';

export default {
  name: 'StaleBanner',
  props: {
    lastAt: { type: [String, Number], default: null },
    hours: { type: Number, default: 12 },
  },
  setup(props) {
    const show = computed(() => isStale(props.lastAt, props.hours));
    const text = computed(() => {
      const h = hoursSince(props.lastAt);
      if (h === null) return '未取得最近同步时间，以下数据可能已过期';
      return `数据已 ${Math.floor(h)} 小时未同步（最近同步 ${dateText(props.lastAt)}），以下结果可能已过期`;
    });
    return { show, text };
  },
  template: `<div v-if="show" class="wb-banner" data-tone="warn" role="status" data-banner="stale">
    <span class="wb-banner__text">{{ text }}</span><slot></slot>
  </div>`,
};
