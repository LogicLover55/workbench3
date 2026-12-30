// 候选生成进度条（P9 §2.1）：常驻在候选 tab 顶部，消费 GET /api/transfer/refresh-status
//
// 为什么需要它：后端的候选刷新是"起子进程抓 OA + 重算"的分钟级任务（localwrite/candidates.js），
// 提交后 HTTP 立刻返回，2.1 时代用户只能隔几分钟自己点「刷新读取」看数量变没变——典型的黑盒等待。
// 任务状态后端已经写进 data/candidate_refresh.json（state/currentStep/stepIndex/stepCount/pid/
// startedAt/endedAt/error），这里只负责展示。
//
// 轮询策略（避免无意义请求）：
//   - 正在跑：2.5 秒一次
//   - 空闲：20 秒一次（只为捕获「在另一个页签/窗口点了刷新」的情况；一次读本地 json，代价极低）
//   - 收到 'wb:transfer-refresh-started' 事件（_page.js 提交成功后派发）：立即拉一次并切到快跑模式
// 状态从 running 变成 done/failed 的那一刻 toast + emit('reload')，让列表自动变新，用户不用再手动点。
import { ref, computed, onMounted, onBeforeUnmount } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify, storage } from '../stores/app.js';

const FAST = 2500;
const IDLE = 20000;

function durationText(fromIso, toMs) {
  const t0 = Date.parse(String(fromIso || '').replace(' ', 'T'));
  if (!Number.isFinite(t0)) return '';
  const sec = Math.max(0, Math.round(((toMs || Date.now()) - t0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
}

export default {
  name: 'RefreshProgress',
  emits: ['reload'],
  setup(props, { emit }) {
    const st = ref(null);            // 当前任务状态（transfer）
    const dismissed = ref('');       // 用户点过 × 的那次任务 endedAt，之后不再自动弹
    const tick = ref(0);             // 只为让"已用时"每秒走一下
    let timer = 0; let ticker = 0; let lastState = null;

    const DISMISS_KEY = 'wb3.transferRefresh.dismissed';

    const isRunning = computed(() => !!(st.value && st.value.running));
    const visible = computed(() => {
      const s = st.value;
      if (!s) return false;
      if (s.running) return true;
      if (!s.endedAt) return false;
      if (dismissed.value && dismissed.value === s.endedAt) return false;
      return true;
    });
    const tone = computed(() => {
      const s = st.value;
      if (!s) return 'info';
      if (s.running) return 'info';
      return s.state === 'done' ? 'ok' : 'danger';
    });
    const headText = computed(() => {
      const s = st.value;
      if (!s) return '';
      if (s.running) {
        const n = s.stepCount ? `第 ${s.stepIndex || 1}/${s.stepCount} 步：` : '';
        return `正在生成候选 · ${n}${s.currentStep || '准备中'} · 已用时 ${durationText(s.startedAt) || '—'}`;
      }
      if (s.state === 'done') return `候选已更新 · ${s.startedAt} 开始，耗时 ${Math.round((s.ms || 0) / 1000)} 秒`;
      return `候选刷新失败 · ${s.error || '原因见日志'}`;
    });
    const detailText = computed(() => {
      const s = st.value;
      if (!s || s.running) return '';
      const copied = s.result && s.result.copied ? s.result.copied.map(c => `${c.name}（${c.counts ? (c.counts.items ?? c.counts.docs ?? '') + ' 条' : c.bytes + ' 字节'}）`).join('、') : '';
      return copied ? `已更新：${copied}` : '';
    });
    // 进度只取 10 的整数档（data-pct），宽度全部写在样式表里 —— 项目约束「组件内不写内联 style」，
    // 所以不能 :style="{width: pct + '%'}"。档位粒度对"第 1/2 步 → 第 2/2 步"足够。
    const pct = computed(() => {
      const s = st.value;
      if (!s) return 0;
      if (!s.running) return 100;
      if (!s.stepCount) return 10;
      // 以"已完成步数"为基准（第 1 步 = 刚起步 10%，第 2 步 = 50%，全部完成 100%），
      // 用 stepIndex 直接算是第一步就过半，会让人误以为快好了
      return Math.min(100, Math.max(10, Math.round(((s.stepIndex || 1) - 1) / s.stepCount * 100 / 10) * 10));
    });

    async function pull() {
      try {
        const d = await api.transfer.refreshStatus();
        const next = (d && d.transfer) || null;
        const prev = st.value;
        st.value = next;
        // running → 结束：通知 + 刷新列表（只在这一刻做一次，避免轮询把列表刷个不停）
        if (prev && prev.running && next && !next.running) {
          if (next.state === 'done') {
            notify(`候选已更新（耗时 ${Math.round((next.ms || 0) / 1000)} 秒）`, 'ok', 8000);
          } else {
            toast(`候选刷新失败：${next.error || '原因见日志'}`, 'danger', 15000);
          }
          emit('reload');
        }
        // 内部有人点过刷新（另一个页签/窗口）：同样在结束时刷新本页列表
        if (!prev && next && next.state === 'done' && next.endedAt) {
          // 首次加载就碰到"刚跑完"：只在 3 分钟内算新鲜，避免每次进来都刷
          const ended = Date.parse(String(next.endedAt).replace(' ', 'T'));
          if (Number.isFinite(ended) && Date.now() - ended < 180000 && next.endedAt !== dismissed.value) emit('reload');
        }
        lastState = next ? next.state : null;
      } catch (e) {
        // 状态接口读不到不影响主流程（页面数据仍可看），静默降级
        st.value = st.value || null;
      }
      schedule();
    }

    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(pull, isRunning.value ? FAST : IDLE);
    }

    function onStarted() {
      st.value = { ...(st.value || {}), running: true, state: 'running', startedAt: new Date().toLocaleString('sv-SE'), stepIndex: 1, stepCount: 2, currentStep: '准备中' };
      clearTimeout(timer);
      timer = setTimeout(pull, 600);
    }
    function dismiss() {
      if (st.value && st.value.endedAt) {
        dismissed.value = st.value.endedAt;
        try { if (storage) storage.setItem(DISMISS_KEY, dismissed.value); } catch (e) { /* ignore */ }
      }
    }

    onMounted(() => {
      try { dismissed.value = (storage && storage.getItem(DISMISS_KEY)) || ''; } catch (e) { dismissed.value = ''; }
      window.addEventListener('wb:transfer-refresh-started', onStarted);
      ticker = setInterval(() => { tick.value += 1; }, 1000);
      pull();
    });
    onBeforeUnmount(() => {
      window.removeEventListener('wb:transfer-refresh-started', onStarted);
      clearTimeout(timer);
      clearInterval(ticker);
    });

    return { st, visible, tone, isRunning, headText, detailText, pct, dismiss, lastState };
  },
  template: `<div v-if="visible" class="wb-refresh" :data-tone="tone" role="status">
    <div class="wb-refresh__row">
      <span class="wb-refresh__dot" aria-hidden="true"></span>
      <span class="wb-refresh__text">{{ headText }}</span>
      <span v-if="detailText" class="wb-refresh__detail">{{ detailText }}</span>
      <button v-if="!isRunning" type="button" class="wb-refresh__x" aria-label="收起" title="收起" @click="dismiss">×</button>
    </div>
    <div class="wb-refresh__bar" :data-pct="pct" :data-indeterminate="isRunning && !st.stepCount ? '1' : null" aria-hidden="true">
      <i></i>
    </div>
  </div>`,
};
