// 新增状态标记组（范围外·不处理 / 待补抓销方税号 / OA 金额待补抓表单）：每种带 data-flag，主题可分别着色
import StatusBadge from './StatusBadge.js';

export default {
  name: 'FlagList',
  components: { StatusBadge },
  props: { codes: { type: Array, default: () => [] } },
  template: `<span class="wb-flags" v-if="codes && codes.length">
    <StatusBadge v-for="c in codes" :key="c" kind="flag" :code="c" />
  </span>`,
};
