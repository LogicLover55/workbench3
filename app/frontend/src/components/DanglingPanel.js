// 悬挂写入核实面板（2026-12-20，阶段 0 · A3）
// 起因：v3_external_write 里 writing / write_unknown 超过 2 分钟的记录（如 id=103 卡了 10 天）没有任何入口能看到。
// 本面板：打开即拉 GET /api/v3/gateway/dangling（只读），逐条点「回读核实」走
// POST /api/v3/gateway/dangling/:id/readback → 网关回读外部系统：已写入 → 已核实；未写入 → 未生效（可重新提交）。
import { ref, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { writeInfo, toast, notify } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';
import FixHint from './FixHint.js';

export default {
  name: 'DanglingPanel',
  components: { FixHint },
  props: { open: { type: Boolean, default: false } },
  emits: ['close', 'done'],
  setup(props, { emit }) {
    const list = ref(null);
    const loading = ref(false);
    const err = ref('');
    const errCode = ref('');
    const busyId = ref(null);
    const last = ref(null);
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint || '');

    const tone = computed(() => {
      if (err.value) return 'danger';
      if (!list.value) return 'warn';
      return list.value.count ? 'warn' : 'ok';
    });
    const toneText = computed(() => {
      if (loading.value) return '正在读取悬挂写入清单…';
      if (err.value) return '加载失败';
      if (!list.value) return '';
      return list.value.count ? `有 ${list.value.count} 条外部写入结果还没核实` : '没有悬挂的写入';
    });

    const STATUS_TEXT = { writing: '写入中（中途断了）', write_unknown: '结果未知' };
    const stText = s => STATUS_TEXT[s] || '待核实';
    function ageText(it) {
      const m = it.ageMinutes;
      if (m == null) return '时间未知';
      if (m < 60) return `${m} 分钟`;
      if (m < 1440) return `${Math.floor(m / 60)} 小时`;
      return `${Math.floor(m / 1440)} 天`;
    }

    async function load(clearMsg) {
      loading.value = true; err.value = ''; errCode.value = '';
      if (clearMsg !== false) last.value = null;
      try { list.value = await api.v3.gatewayDangling(); }
      catch (e) { err.value = (e && e.message) || '加载失败'; errCode.value = (e && e.code) || ''; }
      finally { loading.value = false; }
    }

    watch(() => props.open, v => { if (v) { last.value = null; load(); } }, { immediate: true });

    async function readback(it) {
      if (busyId.value != null) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      busyId.value = it.id; err.value = ''; errCode.value = '';
      try {
        const r = await api.v3.gatewayDanglingReadback(it.id);
        last.value = { id: it.id, status: (r && r.status) || '', reason: (r && r.reason) || '' };
        if (r && r.status === 'verified') toast(`第 ${it.id} 条：已核实，外部系统确实写进去了`, 'ok');
        else if (r && r.status === 'failed') notify(`第 ${it.id} 条：已核实，外部系统没有这次写入`, 'warn');
        else toast(`第 ${it.id} 条：暂时判断不了，已保留待核实`, 'info');
        await load(false);
        emit('done');
      } catch (e) {
        err.value = (e && e.message) || '回读核实失败';
        errCode.value = (e && e.code) || '';
      } finally { busyId.value = null; }
    }

    return { list, loading, err, errCode, busyId, last, ro, hint, tone, toneText, stText, ageText, readback };
  },
  template: `<div v-if="open" class="wb-confirm wb-syncres" role="dialog" aria-modal="true" aria-label="悬挂写入核实" data-dialog="dangling" :data-tone="tone">
    <div class="wb-confirm__box wb-syncres__box">
      <h3 class="wb-confirm__title">悬挂写入核实</h3>
      <p class="wb-syncres__tag">{{ toneText }}</p>
      <p v-if="err" class="wb-syncres__errline">{{ err }}</p>
      <FixHint v-if="err && errCode" :code="errCode" />
      <template v-if="list">
        <p class="wb-syncres__notes">这些写入超过 2 分钟仍无结果（进程中断或超时）。回读核实：查到即已写入，查不到即未生效。</p>
        <p v-if="!list.count" class="wb-syncres__notes">当前没有需要核实的记录。</p>
        <div v-for="it in list.items" :key="it.id" class="wb-syncres__err">
          <p class="wb-syncres__errline">
            <b>第 {{ it.id }} 条 · {{ it.targetLabel }}</b> · {{ stText(it.status) }} · 已悬挂 {{ ageText(it) }}
          </p>
          <p class="wb-syncres__notes">动作 {{ it.action }} · 对象 {{ it.objectType }} {{ it.objectId }} · 记录时间 {{ it.createdAt }}</p>
          <p v-if="it.reason" class="wb-syncres__notes">上次说明：{{ it.reason }}</p>
          <FixHint :code="it.status" />
          <p v-if="last && last.id === it.id" class="wb-syncres__notes">核实结果：{{ stText(last.status) }}{{ last.reason ? ' · ' + last.reason : '' }}</p>
          <button type="button" class="wb-btn" data-variant="primary" :disabled="busyId === it.id || ro" :title="ro ? hint : null" @click="readback(it)">{{ busyId === it.id ? '回读中…' : '回读核实' }}</button>
        </div>
      </template>
      <div class="wb-confirm__actions">
        <button type="button" class="wb-btn" @click="$emit('close')">关闭</button>
      </div>
    </div>
  </div>`,
};
