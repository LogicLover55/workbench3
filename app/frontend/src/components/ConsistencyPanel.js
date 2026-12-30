// 一致性质检明细面板（2026-12-17）
// 起因：同步收尾链第 ⑦ 步发现派生漂移只把计数写进告警文案，用户只看到「发现 N 处派生漂移」，
// 不知道是哪几张单、差在哪，也没法一键处理。
// 本面板：打开即拉 GET /api/v3/consistency（只读、全量明细），按 5 类分组列出「库内 → 重算」；
// 「一键修复」走 POST /api/v3/consistency/repair {apply:true}（后端先整库备份 → 重算落库 → 复检 → 留痕）。
import { ref, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { writeInfo, toast, label } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';

export default {
  name: 'ConsistencyPanel',
  props: { open: { type: Boolean, default: false } },
  emits: ['close', 'repaired'],
  setup(props, { emit }) {
    const rep = ref(null);
    const loading = ref(false);
    const busy = ref(false);
    const confirming = ref(false);
    const err = ref('');
    const msg = ref('');
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint || '');

    const stText = code => (code == null || code === '' ? '（空）' : (label('status', code).label || String(code)));
    const actText = code => (code == null || code === '' ? '（空）' : (label('action', code).label || String(code)));

    const tone = computed(() => {
      const r = rep.value;
      if (err.value) return 'danger';
      if (!r) return 'warn';
      return r.ok ? 'ok' : 'warn';
    });
    const toneText = computed(() => {
      if (loading.value) return '正在只读重算核对…';
      if (err.value) return '加载失败';
      const r = rep.value;
      if (!r) return '';
      if (r.ok) return `一致性正常 · 0 处漂移 · 检查 ${r.checked} 张单据`;
      return `发现 ${r.driftCount} 处派生漂移 · 检查 ${r.checked} 张单据`;
    });

    const sections = computed(() => {
      const r = rep.value;
      const s = (r && r.samples) || {};
      const out = [];
      const push = (title, arr, fmt) => { if (arr && arr.length) out.push({ title, lines: arr.map(fmt) }); };
      push('处理状态不一致（库内 → 重算）', s.status, x => `#${x.oaId} ${x.docNo || ''}：${stText(x.stored)} → ${stText(x.computed)}`);
      push('下一步动作不一致（库内 → 重算）', s.nextAction, x => `#${x.oaId} ${x.docNo || ''}：${actText(x.stored)} → ${actText(x.computed)}`);
      push('需票字段不一致', s.needFlags, x => `#${x.oaId} ${x.docNo || ''} ${x.field === 'needs_invoice_auto' ? '是否需票(自动)' : '缺票动作'}：${x.stored == null ? '（空）' : x.stored} → ${x.computed == null ? '（空）' : x.computed}`);
      push('异常应派生但库内缺记录', s.exceptionsMissing, x => `${x.key}${x.docNo ? '（' + x.docNo + '）' : ''}${x.reason ? '：' + x.reason : ''}`);
      push('异常库内仍挂着但已不该派生', s.exceptionsStale, x => `${x.key}${x.oaId ? '（单据 #' + x.oaId + '）' : ''}${x.reason ? '：' + x.reason : ''}`);
      return out;
    });

    async function fetchReport(clearMsg) {
      loading.value = true; err.value = '';
      if (clearMsg !== false) msg.value = '';
      try { rep.value = await api.v3.consistency(); }
      catch (e) { err.value = (e && e.message) || '加载失败'; }
      finally { loading.value = false; }
    }

    watch(() => props.open, v => {
      if (v) { confirming.value = false; rep.value = null; fetchReport(); }
    }, { immediate: true });

    function askRepair() {
      if (busy.value) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      confirming.value = true;
    }

    async function doRepair() {
      if (busy.value) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      busy.value = true; err.value = '';
      try {
        const r = await api.v3.consistencyRepair({ apply: true });
        confirming.value = false;
        if (r && r.error) {
          err.value = String(r.error);
        } else if (r && r.ok) {
          const after = r.afterDrift != null ? r.afterDrift : (r.afterCounts ? Object.values(r.afterCounts).reduce((a, b) => a + b, 0) : 0);
          const bk = r.backup ? String(r.backup).split(/[\\/]/).pop() : '';
          msg.value = `已修复 ${r.fixed || 0} 张单，复检 ${after} 处漂移${bk ? '；备份 ' + bk : ''}`;
          toast('一致性质检：漂移已修复', 'ok');
          emit('repaired');
        } else {
          msg.value = `修复后复检仍有 ${r && r.driftCount != null ? r.driftCount : '?'} 处漂移`;
        }
        await fetchReport(false);
      } catch (e) {
        err.value = (e && e.message) || '修复失败';
      } finally {
        busy.value = false;
      }
    }

    return { rep, loading, busy, confirming, err, msg, ro, hint, tone, toneText, sections, askRepair, doRepair };
  },
  template: `<div v-if="open" class="wb-confirm wb-syncres" role="dialog" aria-modal="true" aria-label="一致性质检明细" data-dialog="consistency" :data-tone="tone">
    <div class="wb-confirm__box wb-syncres__box">
      <h3 class="wb-confirm__title">一致性质检明细</h3>
      <p class="wb-syncres__tag">{{ toneText }}</p>
      <p v-if="err" class="wb-syncres__errline">{{ err }}</p>
      <template v-if="rep">
        <p class="wb-syncres__notes">核对时间 {{ rep.generatedAt }} · 库 {{ rep.db }}</p>
        <ul v-if="rep.ok" class="wb-syncres__sum"><li>状态 / 下一步 / 需票字段 / 异常 全部一致，无需修复。</li></ul>
        <div v-for="(sec, i) in sections" :key="i" class="wb-syncres__err">
          <p class="wb-syncres__errline"><b>{{ sec.title }}（{{ sec.lines.length }}）</b></p>
          <ul class="wb-confirm__list"><li v-for="(t, j) in sec.lines" :key="j">{{ t }}</li></ul>
        </div>
        <p v-if="msg" class="wb-syncres__notes">{{ msg }}</p>
        <p v-if="confirming" class="wb-syncres__notes">先整库备份 → 按漂移单据重算 → 立即复检。只改状态/异常派生数据，不动金额、发票和凭证。</p>
      </template>
      <div class="wb-confirm__actions">
        <template v-if="confirming">
          <button type="button" class="wb-btn" data-variant="primary" :disabled="busy" @click="doRepair">{{ busy ? '修复中…' : '确认修复' }}</button>
          <button type="button" class="wb-btn" :disabled="busy" @click="confirming = false">取消</button>
        </template>
        <template v-else>
          <button v-if="rep && !rep.ok" type="button" class="wb-btn" data-variant="primary" :disabled="loading || busy || ro" :title="ro ? hint : null" @click="askRepair">一键修复</button>
          <button type="button" class="wb-btn" @click="$emit('close')">关闭</button>
        </template>
      </div>
    </div>
  </div>`,
};
