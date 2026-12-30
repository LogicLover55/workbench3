// 错误提示「怎么处理」（2026-12-20 阶段 6）—— 错误块就地折叠：标题 + 处理步骤（最多 5 条）+ 跳转链接
// 词典来自 /api/meta/fix-hints（启动时存 app.fixHints）；缺失的 code 不渲染任何东西，只显示原报错文字
import { ref, computed } from '../vue.js';
import { app } from '../stores/app.js';
import { navigate } from '../router.js';

export default {
  name: 'FixHint',
  props: { code: { type: String, default: '' } },
  setup(props) {
    const open = ref(false);
    const hint = computed(() => {
      const k = String(props.code || '').trim();
      return (k && app.fixHints && app.fixHints[k]) || null;
    });
    const steps = computed(() => (hint.value && Array.isArray(hint.value.steps) ? hint.value.steps.slice(0, 5) : []));
    function go() {
      const l = hint.value && hint.value.link;
      if (!l || !l.to || !l.to.key) return;
      navigate(l.to.key, l.to.query || {});
    }
    return { open, hint, steps, go };
  },
  template: `<div v-if="hint" class="wb-fh" data-fix-hint>
    <button type="button" class="wb-fh__toggle" :aria-expanded="open ? 'true' : 'false'" @click="open = !open">{{ open ? '收起处理步骤 ▴' : '怎么处理 ▾' }}</button>
    <div v-if="open" class="wb-fh__body">
      <b class="wb-fh__title">{{ hint.title }}</b>
      <ol class="wb-fh__steps"><li v-for="(s, i) in steps" :key="i">{{ s }}</li></ol>
      <button v-if="hint.link" type="button" class="wb-btn wb-btn--attach" data-variant="ghost" @click="go">{{ hint.link.label }}</button>
    </div>
  </div>`,
};
