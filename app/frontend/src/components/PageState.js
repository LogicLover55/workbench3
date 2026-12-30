// 页面/区块状态：加载中、出错、空、接口未就绪
// 2026-12-03 P0 审计修复：error 态在文字旁直接加「重试」按钮（原来重试只能靠页面顶部的全局「刷新」，
//   位置和报错文字不在一起，容易被忽略）；父组件不传 onRetry 时按钮不渲染，行为不变。
// 2026-12-20 阶段 6：error 态可传 code，在报错文字下就地折叠「怎么处理 ▾」（FixHint）。
import FixHint from './FixHint.js';

export default {
  name: 'ln',
  components: { FixHint },
  props: {
    state: { type: String, default: 'empty' },
    message: { type: String, default: '' },
    code: { type: String, default: '' },
    onRetry: { type: Function, default: null },
    /** 2026-12-21 F4：空态引导一句话 + 可选动作按钮 */
    hint: { type: String, default: '' },
    actionLabel: { type: String, default: '' },
    onAction: { type: Function, default: null },
  },
  computed: {
    text() {
      if (this.message) return this.message;
      return { loading: '加载中…', error: '加载失败', empty: '没有数据', not_ready: '功能暂不可用' }[this.state] || '';
    },
    hintText() {
      if (this.hint) return this.hint;
      if (this.state === 'empty') return '';
      return '';
    },
  },
  template: `<div class="wb-state" :data-state="state" role="status" aria-live="polite">
    <span>{{ text }}</span>
    <p v-if="hintText" class="wb-state__hint">{{ hintText }}</p>
    <button v-if="state === 'error' && onRetry" type="button" class="wb-btn wb-btn--attach" data-variant="ghost" @click="onRetry">重试</button>
    <button v-if="state === 'empty' && onAction" type="button" class="wb-btn wb-btn--attach" data-variant="ghost" @click="onAction">{{ actionLabel || '刷新' }}</button>
    <FixHint v-if="state === 'error' && code" :code="code" />
  </div>`,
};
