// 裁决 / external-facts 引用：fact 可点开查看条目（GET /api/v3/facts/:id），裁决直接显示出处与要点
import { reactive } from '../vue.js';
import { api } from '../api/endpoints.js';
import { friendlyError } from '../stores/app.js';

export default {
  name: 'RefList',
  props: { refs: { type: Array, default: () => [] } },
  setup() {
    const open = reactive({});
    const facts = reactive({});
    async function toggle(r) {
      const k = r.type + ':' + (r.id || r.source);
      open[k] = !open[k];
      if (open[k] && r.type === 'fact' && !facts[r.id]) {
        facts[r.id] = { loading: true };
        try { facts[r.id] = { data: await api.v3.fact(r.id) }; } catch (e) { facts[r.id] = { error: friendlyError(e) }; }
      }
    }
    const keyOf = r => r.type + ':' + (r.id || r.source);
    return { open, facts, toggle, keyOf };
  },
  template: `<ul class="wb-refs" v-if="refs && refs.length">
    <li v-for="r in refs" :key="keyOf(r)" class="wb-ref" :data-type="r.type">
      <button type="button" class="wb-ref__btn" :aria-expanded="open[keyOf(r)] ? 'true' : 'false'" @click="toggle(r)">{{ r.type === 'fact' ? '事实 ' + r.id : '裁决' }}</button>
      <div v-if="open[keyOf(r)]" class="wb-ref__body">
        <template v-if="r.type === 'fact'">
          <span v-if="facts[r.id] && facts[r.id].loading">加载中…</span>
          <span v-else-if="facts[r.id] && facts[r.id].error">{{ facts[r.id].error }}</span>
          <dl v-else-if="facts[r.id] && facts[r.id].data" class="wb-kv">
            <dt class="wb-kv__k">事实</dt><dd class="wb-kv__v">{{ facts[r.id].data.fact }}</dd>
            <dt class="wb-kv__k">口径</dt><dd class="wb-kv__v">{{ facts[r.id].data.value }}</dd>
            <dt class="wb-kv__k">原因</dt><dd class="wb-kv__v">{{ facts[r.id].data.why }}</dd>
            <dt class="wb-kv__k">代码出处</dt><dd class="wb-kv__v wb-mono" data-raw="1">{{ facts[r.id].data.source }}</dd>
            <dt class="wb-kv__k">状态</dt><dd class="wb-kv__v">{{ facts[r.id].data.status }}</dd>
          </dl>
        </template>
        <span v-else>{{ r.text }}</span>
      </div>
    </li>
  </ul>`,
};
