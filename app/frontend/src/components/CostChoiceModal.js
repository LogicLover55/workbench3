// 成本科目选择框 / 参数填写框（2026-12-14 建立，2026-12-18 扩展 input 型）
//   背景 1：分包结算模板只覆盖「劳务分包 / 机械租赁」两类变体；标题认不出类型时
//   （专业分包 / 材料费 / 零星用工 …）后端 generate 返回 needChoice，让用户自己指定
//   「合同履约成本」下的末级科目，绝不替用户猜科目（猜错就是错账）。
//   背景 2（2026-12-18）：收工程款（747 等）表单不体现「上交公司管理费」，后端 generate
//   返回 kind='input' 的 needChoice，让用户填比例（按 收款总额×比例 四舍五入两位）。
//   边界：只负责收集用户输入，不写库；选完/填完由页面层带参数重发生成请求。
import { computed, ref } from '../vue.js';

export default {
  name: 'CostChoiceModal',
  props: {
    needChoice: { type: Object, required: true },
    onPick: { type: Function, default: null },
    onClose: { type: Function, default: null },
  },
  setup(props) {
    const nc = computed(() => props.needChoice || {});
    const inp = computed(() => nc.value.input || {});
    const isInput = computed(() => nc.value.kind === 'input' && !!inp.value.key);
    const options = computed(() => (nc.value.options || []).filter(o => o && o.key));
    const val = ref(inp.value.default != null ? String(inp.value.default) : '');
    const err = ref('');
    function pick(o) { if (props.onPick) props.onPick(o.key, o); }
    function confirmInput() {
      const raw = String(val.value == null ? '' : val.value).trim();
      if (raw === '') { err.value = '请填写' + (inp.value.label || '数值'); return; }
      const n = Number(raw);
      if (!Number.isFinite(n)) { err.value = '请填写有效数字'; return; }
      if (inp.value.min != null && n < Number(inp.value.min)) { err.value = '不能小于 ' + inp.value.min; return; }
      if (inp.value.max != null && n > Number(inp.value.max)) { err.value = '不能大于 ' + inp.value.max; return; }
      err.value = '';
      if (props.onPick) props.onPick(n, null);
    }
    function close() { if (props.onClose) props.onClose(); }
    function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
    return { nc, inp, isInput, options, val, err, pick, confirm: confirmInput, close, onKey };
  },
  mounted() { document.addEventListener('keydown', this.onKey, true); },
  unmounted() { document.removeEventListener('keydown', this.onKey, true); },
  template: `<div class="wb-cc" role="dialog" aria-modal="true" :aria-label="nc.title || '请选择成本科目'">
    <div class="wb-cc__mask" @click="close"></div>
    <div class="wb-cc__card">
      <div class="wb-cc__head">
        <span class="wb-cc__title">{{ nc.title || '请选择成本科目' }}</span>
        <button type="button" class="wb-src__x" aria-label="关闭" @click="close">×</button>
      </div>
      <div class="wb-cc__body">
        <p v-if="nc.hint" class="wb-cc__hint">{{ nc.hint }}</p>
        <template v-if="isInput">
          <div class="wb-cc__field">
            <label class="wb-cc__label">{{ inp.label || '请输入' }}</label>
            <div class="wb-cc__numwrap">
              <input class="wb-cc__num" type="number" inputmode="decimal" :value="val"
                :placeholder="inp.placeholder || ''" :step="inp.step || 'any'"
                :min="inp.min" :max="inp.max" @input="val = $event.target.value; err = ''" @keydown.enter="confirm" />
              <span v-if="inp.unit" class="wb-cc__unit">{{ inp.unit }}</span>
            </div>
          </div>
          <p v-if="err" class="wb-cc__err">{{ err }}</p>
          <div class="wb-cc__actions">
            <button type="button" class="wb-btn" data-variant="primary" @click="confirm">确定生成</button>
            <button type="button" class="wb-btn" @click="close">取消</button>
          </div>
        </template>
        <template v-else>
          <button v-for="o in options" :key="o.key" type="button" class="wb-cc__opt" @click="pick(o)">
            <span class="wb-cc__label">{{ o.label || o.word || o.key }}</span>
            <span class="wb-cc__sub">借 <span class="mono">{{ o.subjectCode }}</span> {{ o.subjectName || '' }}</span>
            <span v-if="o.creditCode" class="wb-cc__sub">贷 <span class="mono">{{ o.creditCode }}</span> {{ o.creditName || '' }}</span>
          </button>
        </template>
      </div>
    </div>
  </div>`,
};
