// 同步结果弹窗（2026-12-10 用户要求）
// 起因：点完「立即同步」人一般不在页面前守着，原来成功/失败只弹右下角 toast（8~15 秒自己消失），
// 回到电脑前根本分不清这次到底成功还是失败，只能靠"上次同步时间"猜。
// 现在同步结论一律走这个模态框，且必须点「知道了」才关闭：不响应 ESC、点遮罩也不关，
// 避免误触一下结论就没了。纯展示组件：不请求、不写库。
import { computed } from '../vue.js';
import { navigate } from '../router.js';
import FixHint from './FixHint.js';

const TONE_TEXT = { ok: '全部成功', warn: '部分来源失败', danger: '同步失败' };
const TONE_TITLE = { ok: '同步完成', warn: '同步部分失败', danger: '同步失败' };

export default {
  name: 'SyncResultPanel',
  components: { FixHint },
  props: {
    open: { type: Boolean, default: false },
    /** ok / warn / danger —— 只用于 data-tone 上色，具体颜色全在 base.css 里取主题变量 */
    tone: { type: String, default: 'ok' },
    title: { type: String, default: '' },
    /** 逐源摘要行（每行一句话） */
    summary: { type: Array, default: () => [] },
    /** 补充说明（重算未触发原因、耗时、后台收尾链等），小字灰字 */
    notes: { type: Array, default: () => [] },
    /** [{ source, label, message, blockers }] */
    errors: { type: Array, default: () => [] },
    /** 完成时间文案（已格式化） */
    when: { type: String, default: '' },
    /** 2026-12-21 F3：结果页下一步跳转 [{label,target,query}] */
    next: { type: Array, default: () => [] },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const head = computed(() => props.title || TONE_TITLE[props.tone] || '同步结果');
    const toneText = computed(() => TONE_TEXT[props.tone] || '');
    function go(n) { emit('close'); if (n && n.target) navigate(n.target, n.query || {}); }
    const errList = computed(() => (props.errors || []).filter(Boolean).map(e => ({
      label: e.label || e.source || '数据源',
      message: e.message || '（无错误信息）',
      code: e.code || '',
      blockers: Array.isArray(e.blockers) ? e.blockers.filter(Boolean) : [],
    })));
    return { head, toneText, errList, go };
  },
  template: `<div v-if="open" class="wb-confirm wb-syncres" role="alertdialog" aria-modal="true" :aria-label="head" :data-tone="tone" data-dialog="sync-result">
    <div class="wb-confirm__box wb-syncres__box">
      <h3 class="wb-confirm__title">{{ head }}</h3>
      <p class="wb-syncres__tag">{{ toneText }}<template v-if="when"> · 完成于 {{ when }}</template></p>
      <ul v-if="summary.length" class="wb-syncres__sum">
        <li v-for="(s, i) in summary" :key="'s' + i">{{ s }}</li>
      </ul>
      <ul v-if="notes.length" class="wb-syncres__notes">
        <li v-for="(t, i) in notes" :key="'n' + i">{{ t }}</li>
      </ul>
      <div v-for="(e, i) in errList" :key="'e' + i" class="wb-syncres__err">
        <p class="wb-syncres__errline"><b>{{ e.label }}</b>：{{ e.message }}</p>
        <ul v-if="e.blockers.length" class="wb-confirm__list">
          <li v-for="(b, j) in e.blockers" :key="'b' + j">{{ b }}</li>
        </ul>
        <FixHint v-if="e.code" :code="e.code" />
      </div>
      <div class="wb-confirm__actions">
        <button v-for="(n, i) in next" :key="'x' + i" type="button" class="wb-btn" @click="go(n)">{{ n.label }}</button>
        <button type="button" class="wb-btn" data-variant="primary" @click="$emit('close')">知道了</button>
      </div>
    </div>
  </div>`,
};
