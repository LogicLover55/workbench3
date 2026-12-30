// 月结办理（2026-12-22）：松岭先跑通——固定顺序 手工草稿 → 确认写入 NCC → 刷余额核对 → 序号1/2/3 → 终验 → 完成月结(加锁)
//   后端：GET /api/closing/flow；本地写 generate/cancel/complete/unlock；外部动作 refresh/transfer(trigger:'ui')
//   OA 侧只提示不强制（见月结检查清单），本页门禁只看 NCC 与月结顺序。
//   交互收敛（2026-12-22 晚）：页内只保留一个「下一步」主按钮；转账表不再每行摆一个执行按钮；
//   页顶「刷新」= 重读本页缓存，页内「重拉 NCC 余额」= 真去 NCC 抓余额并核对，文案与 tooltip 区分。
import { computed, reactive, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify } from '../stores/app.js';
import ConfirmPanel from './ConfirmPanel.js';

const yuan = (c) => (c == null ? '--' : (Number(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));
const STATUS = {
  preview: ['待生成草稿', 'info'], skip: ['本期无发生', 'ok'], draft: ['草稿待确认写入', 'warn'],
  written: ['已写入·待刷新余额', 'warn'], done: ['已完成', 'ok'], blocked: ['有阻断', 'danger'],
  todo: ['待办理', 'info'], cancelled: ['草稿已撤销', 'warn'], failed: ['失败待处理', 'danger'],
  history: ['历史已结转', 'ok'],
};
const CHECK_LABEL = { preview: '预览态', draft: '未写入', entered: '已写NCC', cancelled: '已撤销' };
const DRAFT_ST = ['draft', 'exported'];

export default {
  name: 'ClosingFlow',
  components: { ConfirmPanel },
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({ view: null, busy: '' });
    const cf = reactive({ open: false, title: '', actionLabel: '确认', note: '', impact: '', undo: '', targets: [], needReason: false, reason: '', fn: null });
    watch(() => props.data, (v) => { st.view = v || null; }, { immediate: true });
    const v = computed(() => st.view || {});
    const book = () => v.value.book || (props.ctx && props.ctx.book) || 'proj_a';
    const period = () => v.value.period || (props.ctx && props.ctx.period) || '';
    const busy = () => !!st.busy;
    const can = (k) => !!(v.value.can && v.value.can[k]);
    const manualSteps = computed(() => (v.value.steps || []).filter(s => s.kind === 'manual'));
    const transferSteps = computed(() => (v.value.steps || []).filter(s => s.kind === 'transfer'));
    const isHistory = computed(() => !!(v.value.historical && v.value.historical.yes));
    const ps = computed(() => v.value.periodState || {});
    const isLocked = computed(() => !!ps.value.locked);
    const statusOf = (s) => STATUS[s] || [s || '未知', 'info'];
    const linesOf = (s) => (s && s.lines) || [];

    const stageLabel = computed(() => {
      if (isHistory.value) return '已结转（历史月份）';
      if (isLocked.value) return '已月结 · 已锁定';
      if (ps.value.completed && !isLocked.value) return '已解锁（需重新终验再完成月结）';
      if ((v.value.plan || {}).generated) return '办理中';
      const steps = v.value.steps || [];
      if (steps.some(s => ['done', 'draft', 'written', 'failed'].includes(s.status))) return '办理中';
      return '未开始';
    });
    const badgeText = computed(() => (isLocked.value ? '已锁定' : ((v.value.gates && v.value.gates.ok) ? '门禁通过' : '有阻断')));
    const badgeTone = computed(() => (isLocked.value ? 'ok' : ((v.value.gates && v.value.gates.ok) ? 'info' : 'warn')));

    const manualProgress = computed(() => {
      const list = manualSteps.value;
      const done = list.filter(s => s.status === 'done' || s.status === 'skip' || s.status === 'history').length;
      return `${done}/${list.length}`;
    });
    const transferProgress = computed(() => {
      const list = transferSteps.value;
      const done = list.filter(s => s.status === 'done' || s.status === 'history').length;
      return `${done}/${list.length}`;
    });
    const voucherTrail = computed(() => {
      const nos = [];
      for (const s of v.value.steps || []) {
        if (s.kind === 'manual' && s.draft && s.draft.nccNum) nos.push(Number(s.draft.nccNum));
        if (s.kind === 'transfer' && s.voucherNo) nos.push(Number(s.voucherNo));
      }
      return nos.sort((a, b) => a - b).map(n => `#${n}`).join('、');
    });

    const showBlockers = computed(() => (v.value.gates && v.value.gates.blockers) || []);
    const showAdvisories = computed(() => {
      const raw = [...((v.value.gates && v.value.gates.advisories) || []), ...((v.value.prior && v.value.prior.advisories) || [])];
      const seen = new Set(); const out = [];
      const legacyShown = !!(v.value.legacy && v.value.legacy.has);
      for (const t of raw) {
        if (seen.has(t)) continue;
        if (legacyShown && /5501 成对遗留差异已登记/.test(t)) continue;
        seen.add(t); out.push(t);
      }
      return out;
    });

    // 唯一「下一步」主按钮：按状态机推当前能做的下一个动作（不再同时摆一排禁用/重复按钮）
    const nextAction = computed(() => {
      if (isHistory.value || isLocked.value) return null;
      const pending = manualSteps.value.filter(s => s.draft && DRAFT_ST.includes(s.draft.status) && s.canWrite);
      if (!(v.value.plan && v.value.plan.generated)) {
        return can('generateDrafts') ? { kind: 'generate', label: '生成手工结转草稿' } : null;
      }
      if (!(v.value.balance && v.value.balance.balanceFresh)) {
        return can('refreshBalance') ? { kind: 'refresh', label: '重拉 NCC 余额并核对' } : null;
      }
      if (pending.length) return { kind: 'writeAll', label: `写入 NCC 并核对（${pending.length} 张草稿）` };
      const t = transferSteps.value.find(s => s.status === 'todo' && can(s.key));
      if (t) {
        const short = String(t.label || '').replace(/^自定义转账\s*序号\s*\d+\s*/, '') || t.label;
        return { kind: 'transfer', step: t, label: `执行序号${t.seq} · ${short}` };
      }
      if (can('complete')) return { kind: 'complete', label: '完成月结并加锁' };
      return null;
    });

    async function act(key, fn) {
      if (st.busy) return;
      st.busy = key;
      try { await fn(); } catch (e) { toast(e.message || String(e), 'danger'); if (e.blockers && e.blockers.length) toast(e.blockers.slice(0, 3).join('；'), 'warn', 7000); }
      finally { st.busy = ''; }
    }
    function setView(r) { if (r && r.flow) st.view = r.flow; else emit('reload'); }
    function ask(opts) { Object.assign(cf, { open: true, title: '', actionLabel: '确认', note: '', impact: '', undo: '', targets: [], needReason: false, reason: '', fn: null }, opts || {}); }
    function closeConfirm() { if (st.busy) return; cf.open = false; cf.fn = null; }
    async function runConfirm() {
      if (st.busy) return;
      if (cf.needReason && !String(cf.reason || '').trim()) { toast('解锁必须填写原因', 'warn'); return; }
      const f = cf.fn; cf.open = false;
      if (f) await f();
      cf.fn = null; cf.reason = '';
    }

    function refresh() {
      return act('refresh', async () => {
        const r = await api.closing.flowRefresh({ book: book(), period: period() });
        setView(r); toast('已从 NCC 重拉当月余额并核对', 'ok');
      });
    }
    function generate() {
      const go = () => act('generate', async () => {
        const r = await api.closing.flowGenerate({ book: book(), period: period(), apply: true });
        setView(r); toast(`已生成 ${(r.generated || []).length} 张手工结转草稿`, 'ok');
      });
      if ((v.value.plan || {}).generated) {
        ask({
          title: '重新生成手工结转草稿', actionLabel: '确认重新生成',
          impact: '作废未写入 NCC 的旧草稿，并按当前余额重新生成全部手工结转草稿（金额只读，以最新余额为准）。',
          undo: '已生成草稿为本地记录；重新生成后旧草稿标记为已撤销，不能撤回。',
          note: '只写本工作台的草稿，不会写 NCC。',
          fn: go,
        });
      } else return go();
    }
    function cancelDraft(s) {
      if (!s.draft) return;
      ask({
        title: '作废月结草稿', actionLabel: '作废草稿',
        targets: [`${s.draft.draftNo} ${s.label} ¥${yuan(s.amountCents)}`],
        impact: '只把这张未写入 NCC 的草稿标记为已撤销；金额与分录不再参与写入。',
        undo: '作废后可重新生成草稿（未写入任何外部系统前均可重来）。',
        note: '只改本工作台草稿状态，不写 NCC。',
        fn: () => act('cancel:' + s.key, async () => {
          const r = await api.closing.flowCancel({ book: book(), period: period(), step: s.key, apply: true });
          setView(r); toast('草稿已作废', 'ok');
        }),
      });
    }
    function writeAll() {
      const pend = manualSteps.value.filter(s => s.draft && DRAFT_ST.includes(s.draft.status) && s.canWrite);
      if (!pend.length) return;
      ask({
        title: `写入 NCC 并逐张核对（${pend.length} 张）`, actionLabel: `写入 ${pend.length} 张`,
        targets: pend.map(s => `${s.draft.draftNo} ${s.label} ¥${yuan(s.amountCents)}`),
        impact: '按顺序在 NCC 生成记账凭证（日期为结转月末最后一天）；每写入一张立即重拉当月余额并核对，再写下一张。',
        undo: '外部写入不会自动撤销；确需修改要按删除重录+改回原凭证号的回退流程人工处理。',
        note: '点确认后会真正写入 NCC，本页不能撤回。',
        fn: () => act('writeAll', async () => {
          const todo = pend.slice();
          for (let i = 0; i < todo.length; i++) {
            const s = todo[i];
            const r = await api.v3.gatewaySubmit('vouchers.writeDraft', [String(s.draft.id)]);
            const bad = (r.submitted || []).filter(x => x && (x.ok === false || x.error || x.reason));
            if (bad.length) throw new Error(`${s.label} 写入失败：` + bad.map(x => x.reason || x.error || '未知原因').join('；'));
            const fr = await api.closing.flowRefresh({ book: book(), period: period() });
            setView(fr);
            notify(`已写入并核对 ${i + 1}/${todo.length}：${s.label}`, 'ok');
          }
        }),
      });
    }
    function transfer(s) {
      if (!s) return;
      const legacy = (s.key === 'transfer_1' && (v.value.legacy || {}).has) ? `；并在本凭证内按已登记遗留差异调平（${v.value.legacy.note}）` : '';
      ask({
        title: `执行 ${s.label}`, actionLabel: `执行序号${s.seq || ''}`,
        impact: `在工作台调用 NCC 自定义转账，生成结转凭证${legacy}。执行后序号1将锁死手工步骤。`,
        undo: '外部写入不会自动撤销；如需改动需按备份→删除→重跑→改回原号的回退流程处理。',
        note: '点确认后会真正写入 NCC；写后自动重拉余额并核对 5501 成对归零。',
        fn: () => act('transfer:' + s.key, async () => {
          const r = await api.closing.flowTransfer({ book: book(), period: period(), step: s.key });
          setView(r); notify(r.voucherNo ? `已执行：${r.voucherNo}号 ¥${yuan(r.amountCents)}` : '无凭证生成（无结转数据，正常）', 'ok');
        }),
      });
    }
    function complete() {
      ask({
        title: '完成月结并加锁', actionLabel: '完成月结',
        impact: '把本期标记为已月结并加锁：本期间的手工草稿/写入/结转/刷新/重新终验全部被后端拒绝，只能再点「解锁」修改。',
        undo: '可在本页点「解锁」（仅最近已月结期间、必填原因、写审计）；解锁后需重新终验再完成月结。',
        note: '无外部写入，只改本工作台期间锁与审计记录。',
        fn: () => act('complete', async () => {
          const r = await api.closing.flowComplete({ book: book(), period: period(), apply: true });
          setView(r); notify('已完成月结并加锁', 'ok');
        }),
      });
    }
    function unlock() {
      ask({
        title: '解锁已月结期间', actionLabel: '确认解锁', needReason: true,
        impact: '取消本期期间锁；步骤与凭证记录全部保留，但解锁后需重新终验再「完成月结」重新上锁。',
        undo: '解锁动作会记入操作审计（含原因）；之后可再次完成月结重新上锁。',
        note: '只改本工作台的期间锁与审计记录，不写 NCC。',
        fn: () => act('unlock', async () => {
          const r = await api.closing.flowUnlock({ book: book(), period: period(), reason: String(cf.reason || '').trim(), apply: true });
          setView(r); notify('已解锁', 'ok');
        }),
      });
    }
    function runNext() {
      const a = nextAction.value;
      if (!a) return;
      if (a.kind === 'generate') return generate();
      if (a.kind === 'refresh') return refresh();
      if (a.kind === 'writeAll') return writeAll();
      if (a.kind === 'transfer') return transfer(a.step);
      if (a.kind === 'complete') return complete();
    }

    return {
      st, cf, v, busy, can, manualSteps, transferSteps, isHistory, isLocked, ps, statusOf, linesOf, stageLabel,
      badgeText, badgeTone, manualProgress, transferProgress, voucherTrail, showBlockers, showAdvisories, nextAction,
      yuan, CHECK_LABEL, refresh, generate, cancelDraft, writeAll, transfer, complete, unlock, runNext, closeConfirm, runConfirm,
    };
  },
  template: `<div class="wb-cf" data-view="closing-flow">
    <div v-if="!v || v.ok === false" class="wb-page__note" data-tone="danger">{{ (v && v.error) || '无法加载月结办理视图' }}</div>
    <template v-else>
      <div v-if="!isHistory" class="wb-card" data-column="flow" data-grey="1">
        <div class="wb-card__head">
          <h4 class="wb-card__title">{{ v.label }} {{ v.period }} · {{ stageLabel }}</h4>
          <span class="wb-badge" :data-tone="badgeTone">{{ badgeText }}</span>
          <div class="wb-card__actions">
            <button v-if="can('refreshBalance') && !(nextAction && nextAction.kind === 'refresh')" type="button" class="wb-btn" :disabled="busy()" title="从 NCC 重新拉取当月余额并核对" @click="refresh">重拉 NCC 余额</button>
            <button v-if="!isLocked && v.plan && v.plan.generated && can('generateDrafts')" type="button" class="wb-btn" data-variant="ghost" :disabled="busy()" @click="generate">重新生成草稿</button>
            <button v-if="nextAction" type="button" class="wb-btn" data-variant="primary" :disabled="busy()" @click="runNext">{{ nextAction.label }}</button>
            <button v-if="isLocked && can('unlock')" type="button" class="wb-btn" :disabled="busy()" @click="unlock">解锁</button>
          </div>
        </div>
        <p class="wb-page__note">余额拉取：{{ (v.balance && v.balance.pulledAt) || '无' }}（{{ (v.balance && v.balance.rows) || 0 }} 行）｜最近写入：{{ (v.balance && v.balance.lastWriteAt) || '无' }}｜写入后已重拉：{{ (v.balance && v.balance.balanceFresh) ? '是' : '否' }}｜手工步骤 {{ manualProgress }}｜转账 {{ transferProgress }}</p>
        <p v-if="v.plan && v.plan.snapshot" class="wb-page__note">草稿基准余额快照：{{ v.plan.snapshot.pulledAt }}（生成于 {{ v.plan.at }}）</p>
        <p v-if="isLocked" class="wb-page__note">已月结加锁：{{ v.periodState.completedAt || '—' }} · 操作人 {{ v.periodState.completedBy || '—' }} · NCC 凭证 {{ voucherTrail || '—' }}</p>
        <p v-if="!isLocked && v.periodState.completed" class="wb-page__note">已解锁，待重新终验后加锁</p>
        <p v-if="v.legacy && v.legacy.has" class="wb-page__note">遗留调平：{{ v.legacy.note }}</p>
      </div>

      <template v-if="isHistory">
        <div class="wb-card" data-column="flow">
          <div class="wb-card__head">
            <h4 class="wb-card__title">{{ v.label }} {{ v.period }} · {{ stageLabel }}</h4>
            <span class="wb-badge" data-tone="ok">历史已结转</span>
          </div>
          <p class="wb-page__note">{{ v.historical && v.historical.note }}</p>
          <table v-if="v.historical && v.historical.vouchers && v.historical.vouchers.length" class="wb-table">
            <thead><tr><th>历史结转凭证</th><th>日期</th><th>摘要</th><th data-align="right">金额</th></tr></thead>
            <tbody>
              <tr v-for="h in v.historical.vouchers" :key="h.no">
                <td><span class="wb-mono">{{ h.no }} 号</span></td>
                <td>{{ h.date }}</td>
                <td>{{ h.summary }}</td>
                <td data-align="right"><span class="wb-money">{{ yuan(h.amountCents) }}</span></td>
              </tr>
            </tbody>
          </table>
          <p v-else class="wb-page__note">当期无同名结转凭证（无需结转）。</p>
          <p class="wb-page__note">余额拉取：{{ (v.balance && v.balance.pulledAt) || '无' }}（{{ (v.balance && v.balance.rows) || 0 }} 行）</p>
        </div>
      </template>
      <template v-else>
        <div v-if="!isLocked && showBlockers.length" class="wb-card">
          <h4 class="wb-card__title">当前阻断</h4>
          <ul class="wb-card__desc"><li v-for="(b, i) in showBlockers" :key="i">{{ b }}</li></ul>
        </div>
        <div v-if="showAdvisories.length" class="wb-card" data-column="wait">
          <h4 class="wb-card__title">提示</h4>
          <ul class="wb-card__desc"><li v-for="(b, i) in showAdvisories" :key="i">{{ b }}</li></ul>
        </div>

        <div class="wb-sec">一、手工结转草稿</div>
        <table class="wb-table">
          <thead><tr><th>步骤</th><th>状态</th><th data-align="right">金额</th><th>草稿 / 凭证号</th><th>分录 / 说明</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="s in manualSteps" :key="s.key">
              <td><div class="wb-cell-main">{{ s.label }}</div></td>
              <td><span class="wb-badge" :data-tone="statusOf(s.status)[1]">{{ statusOf(s.status)[0] }}</span></td>
              <td data-align="right"><span class="wb-money">{{ yuan(s.amountCents) }}</span></td>
              <td>
                <template v-if="s.draft"><span class="wb-mono">{{ s.draft.draftNo }}</span><div class="wb-cell-sub">{{ CHECK_LABEL[s.draft.status] || s.draft.status }}<template v-if="s.draft.nccNum"> · NCC {{ s.draft.nccNum }}号</template></div></template>
                <span v-else class="wb-cell-sub">{{ s.skipReason || '—' }}</span>
              </td>
              <td>
                <template v-if="s.blockers && s.blockers.length"><div class="wb-cell-sub">{{ s.blockers.join('；') }}</div></template>
                <template v-if="linesOf(s).length">
                  <table class="wb-table">
                    <tbody>
                      <tr v-for="l in linesOf(s)" :key="l.no">
                        <td>{{ l.side === 'debit' ? '借' : '贷' }}</td>
                        <td><span class="wb-mono">{{ l.subjectCode }}</span> {{ l.subjectName }}</td>
                        <td data-align="right"><span class="wb-money">{{ yuan(l.amountCents) }}</span></td>
                        <td><span class="wb-cell-sub">{{ l.aux && l.aux.project ? '项目：' + l.aux.project : '' }}</span></td>
                      </tr>
                    </tbody>
                  </table>
                </template>
                <div v-else-if="s.notes && s.notes.length" class="wb-cell-sub">{{ s.notes.join('；') }}</div>
              </td>
              <td>
                <button v-if="s.draft && (s.draft.status === 'draft' || s.draft.status === 'exported')" type="button" class="wb-btn" data-variant="ghost" :disabled="busy()" @click="cancelDraft(s)">作废草稿</button>
                <span v-else-if="s.status === 'written'" class="wb-cell-sub">待重拉余额核对</span>
              </td>
            </tr>
          </tbody>
        </table>

        <div class="wb-sec">二、自定义转账</div>
        <table class="wb-table">
          <thead><tr><th>步骤</th><th>状态</th><th data-align="right">金额</th><th>凭证号</th><th>说明</th></tr></thead>
          <tbody>
            <tr v-for="s in transferSteps" :key="s.key">
              <td><div class="wb-cell-main">{{ s.label }}</div></td>
              <td><span class="wb-badge" :data-tone="statusOf(s.status)[1]">{{ statusOf(s.status)[0] }}</span></td>
              <td data-align="right"><span class="wb-money">{{ yuan(s.amountCents) }}</span></td>
              <td><span v-if="s.voucherNo" class="wb-mono">{{ s.voucherNo }} 号</span><span v-else class="wb-cell-sub">—</span></td>
              <td><div class="wb-cell-sub">{{ s.note || '' }}</div></td>
            </tr>
          </tbody>
        </table>

        <div class="wb-sec">三、终验（全部通过才可完成月结）</div>
        <table class="wb-table">
          <thead><tr><th>检查项</th><th>结果</th><th>明细</th></tr></thead>
          <tbody>
            <tr v-for="c in (v.verify && v.verify.checks) || []" :key="c.key">
              <td>{{ c.label }}</td>
              <td><span class="wb-badge" :data-tone="c.pass ? 'ok' : 'warn'">{{ c.pass ? '通过' : '未通过' }}</span></td>
              <td><span class="wb-cell-sub">{{ c.detail }}</span></td>
            </tr>
          </tbody>
        </table>
      </template>

      <ConfirmPanel :open="cf.open" :title="cf.title" :action-label="cf.actionLabel" :targets="cf.targets"
        :impact="cf.impact" :undo="cf.undo" :note="cf.note" :busy="busy()" @confirm="runConfirm" @cancel="closeConfirm">
        <template #extra>
          <div v-if="cf.needReason">
            <input v-model="cf.reason" type="text" class="wb-confirm__input" placeholder="解锁原因（必填，写审计）" />
          </div>
        </template>
      </ConfirmPanel>
    </template>
  </div>`,
};
