// 状态徽标：文案一律取 /api/meta/labels（或接口行内已下发的 label），前端不存文案
import { computed } from '../vue.js';
import { label as resolve } from '../stores/app.js';
import Badge from './Badge.js';

export default {
  name: 'StatusBadge',
  components: { Badge },
  props: {
    kind: { type: String, default: 'status' },
    code: { type: [String, Number], default: null },
    label: { type: String, default: null },
  },
  setup(props) {
    const info = computed(() => resolve(props.kind, props.code));
    return { info };
  },
  template: `<Badge :label="label || info.label" :tone="info.tone" :code="info.code" :solid="kind === 'flag' && !!info.blocking"
    :data-kind="kind" :title="kind === 'yishui' && info.code ? '原码：' + info.code : null" :data-flag="kind === 'flag' ? (info.flagKind || info.code) : null" />`,
};
