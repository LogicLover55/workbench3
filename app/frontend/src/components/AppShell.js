// 外壳：侧栏（流程分组 + 待办角标 + 同步信息）/ 顶栏（标题、搜索 /、密度、Ctrl+K）/ 已打开页签条 / 提示条 / 页签面板（多页签并存）
//   P4 二次修订（11-26 11:45）：期间选择器不再放在页签行上方的全局位置，移到各模块自己的工具栏（pages/_page.js），按模块独立保存
//   快捷键：Ctrl+K 命令面板；/ 聚焦搜索；Alt+W 关闭当前页签（Ctrl+W 是浏览器保留键，网页无法拦截）；
//   Alt+← / Alt+→ 切换页签（Ctrl+Tab 同为浏览器保留键）；Alt+1…9 跳到第 N 个页签
import { computed, ref, reactive, watch, onMounted, onBeforeUnmount } from '../vue.js';
import { app, setBook, setDensity, writeInfo, staleHours, syncAgeHours, isDataStale, toast, notify, friendlyError, liveTasks, taskSeconds, refreshSummary, bumpReload, ingestJobAlerts, ALERT_LEVEL_TEXT } from '../stores/app.js';
import { ROUTES, GROUPS, route, tabs, hrefOf, openTab, closeTab, cycleTab, routeOf, tabOf, setTabSearch } from '../router.js';
import { keyAction, tabShortcut } from '../lib/keys.js';
import { dateText, isStale } from '../lib/format.js';
import { api } from '../api/endpoints.js';
import { shouldSendWrite } from '../lib/guard.js';
import StaleBanner from './StaleBanner.js';
import Toasts from './Toasts.js';
import CommandPalette from './CommandPalette.js';
import WriteButton from './WriteButton.js';
import ConfirmPanel from './ConfirmPanel.js';
import SyncResultPanel from './SyncResultPanel.js';
import ConsistencyPanel from './ConsistencyPanel.js';
import DanglingPanel from './DanglingPanel.js';
import BookWizard from './BookWizard.js';
import NotificationCenter from './NotificationCenter.js';
import TabBar from './TabBar.js';
import TabPane from './TabPane.js';

// 2026-12-03：用户反馈侧栏待办角标颜色不统一（总览灰色，其余几个却是红色），要求与总览一致。
// 取消按路由标红的逻辑，所有角标统一走默认色（--wb-side-n）。

export default {
  name: 'AppShell',
  components: { StaleBanner, Toasts, CommandPalette, WriteButton, ConfirmPanel, SyncResultPanel, ConsistencyPanel, DanglingPanel, BookWizard, NotificationCenter, TabBar, TabPane },
  setup() {
    const search = ref(null);
    const wizardOpen = ref(false);
    // 2026-12-21 F1：顶栏/侧栏账套切换器改弹层（列表 + 底部「＋ 新建账套」）
    const bookOpen = ref(false);
    const bookMenu = ref(null);
    function pickBook(key) { bookOpen.value = false; if (key && key !== app.book) setBook(key); }
    function openWizardFromMenu() { bookOpen.value = false; wizardOpen.value = true; }
    function onBookDocClick(e) { if (bookMenu.value && !bookMenu.value.contains(e.target)) bookOpen.value = false; }
    async function onWizardSaved() { try { const p = await api.meta.projects(); if (p && Array.isArray(p.items)) app.projects = p.items; } catch (e) { /* 忽略 */ } }
    function onWizardCreated(key) { if (key) setBook(key); }
    const groups = computed(() => GROUPS.map(g => ({ ...g, routes: ROUTES.filter(r => r.group === g.key) })));
    const current = computed(() => (tabs.active ? routeOf(tabs.active) : null));
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint);
    const bookLabel = computed(() => { const p = app.projects.find(x => x.key === app.book); return p ? p.label : ''; });
    const badgeOf = k => (k === 'index' ? app.badges.exceptions : app.badges[k]);
    const syncText = computed(() => (app.lastSyncAt ? dateText(app.lastSyncAt, 16).slice(5) : '--'));
    const ageText = computed(() => (syncAgeHours.value == null ? '未取得同步时间' : `已过 ${Math.floor(syncAgeHours.value)} 小时`));
    // 2026-12-11：定时任务失败/告警（scheduler 落 job_alerts.json），侧栏红字提示，鼠标悬停看原因
    // 2026-12-14：文案按级别分开（失败 / 需关注 / 有跳过项），不再一律「未完成」
    // 2026-12-28：级别文案与通知中心共用（stores/app.js#ALERT_LEVEL_TEXT）
    const LEVEL_TEXT = ALERT_LEVEL_TEXT;
    const levelText = a => LEVEL_TEXT[(a && a.level) || 'warn'] || '需关注';
    const alertText = computed(() => {
      const a = app.jobAlert;
      if (!a) return '';
      return `${a.label || a.jobKey} ${String(a.at || '').slice(11, 16)} ${levelText(a)}`;
    });
    const alertTitle = computed(() => (app.jobAlert ? String(app.jobAlert.message || '') : ''));
    // ---- 常驻提醒（2026-12-14，用户要求）：没点「知道了」就一直显示，刷新/切页签都在 ----
    const ACK_KEY = 'wb3.alertAcks';
    function readAcks() { try { return JSON.parse(localStorage.getItem(ACK_KEY) || '{}') || {}; } catch (e) { return {}; } }
    const acks = ref(readAcks());
    const alertId = a => String((a && (a.id || `${a.jobKey}|${a.at}`)) || '');
    const pendingAlerts = computed(() => {
      // 同一任务 + 同一级别只留最新一条（12-13 那次 CDP 断连重试 11 次，不合并会刷满屏）；
      // 不同级别仍各留一条 —— 昨天的失败不该被今天"跳过"的提示吞掉。
      const seen = new Set();
      const out = [];
      for (const a of (app.jobAlerts || [])) {
        const id = alertId(a);
        if (acks.value[id]) continue;
        const k = `${a.jobKey || a.label || id}|${a.level || 'warn'}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(a);
        if (out.length >= 4) break;
      }
      return out;
    });
    function saveAcks(m) {
      acks.value = m;
      try {
        let out = m;
        const ks = Object.keys(m);
        if (ks.length > 200) { out = {}; ks.slice(-150).forEach(k => { out[k] = m[k]; }); }
        localStorage.setItem(ACK_KEY, JSON.stringify(out));
      } catch (e) { /* 无 localStorage 时本次会话内仍然生效 */ }
    }
    function ackAlert(a) { saveAcks({ ...acks.value, [alertId(a)]: Date.now() }); }
    function ackAll() { const m = { ...acks.value }; (app.jobAlerts || []).forEach(a => { m[alertId(a)] = Date.now(); }); saveAcks(m); }
    // 2026-12-17：一致性质检告警可点开看明细（计数提示 → ConsistencyPanel）；修复成功后自动确认旧告警并刷新
    const consistencyOpen = ref(false);
    function openConsistency() { consistencyOpen.value = true; }
    function onConsistencyRepaired() {
      for (const a of (app.jobAlerts || [])) if (a && a.jobKey === 'consistency_check') ackAlert(a);
      pollAlert();
      refreshSummary().catch(() => { /* 摘要刷新失败不影响修复结论 */ });
      bumpReload();
    }
    // 各源数据新鲜度：三灯本身就承载状态（色点）与最近成功时刻（绿的显示 HH:mm，异常的显示状态词）
    const SRC_NAMES = { oa: 'OA', yishui: '易税', ncc: 'NCC' };
    const freshTitle = computed(() => (app.freshness || []).map(f => {
      const nm = SRC_NAMES[f.source] || f.source;
      const rs = (f.reasons || []).concat(f.warns || []);
      return rs.length ? `${nm}：${rs.join('；')}` : nm;
    }).join('\n'));
    const freshStale = computed(() => (app.freshness || []).some(f => (f.health ? f.health !== 'ok' : isStale(f.lastOkAt, staleHours.value))));
    // 2026-12-20（阶段 0 · A2/A3）：数据源三灯（OA / 易税 / NCC）+ 环境未就绪暂停提示 + 悬挂写入红点
    const HEALTH_TEXT = { ok: '正常', degraded: '需留意', down: '连不上', unknown: '没跑过' };
    const healthLights = computed(() => {
      const h = app.sourceHealth;
      const list = (h && Array.isArray(h.items)) ? h.items : [];
      const src = list.length ? list : (app.freshness || []);
      return src.map(x => {
        const health = x.health || 'unknown';
        const at = health === 'ok' && x.lastOkAt ? dateText(x.lastOkAt, 16).slice(11) : '';
        return {
          source: x.source,
          label: SRC_NAMES[x.source] || x.source,
          health,
          text: health === 'ok' ? (at || HEALTH_TEXT.ok) : (HEALTH_TEXT[health] || '未知'),
          reason: (x.reasons && x.reasons[0]) || (x.warns && x.warns[0]) || '',
        };
      });
    });
    const dailyBlocked = computed(() => {
      const d = app.sourceHealth && app.sourceHealth.dailySync;
      if (!d || !d.blocked) return '';
      return d.notice || d.reason || '运行环境未就绪';
    });
    const danglingCount = computed(() => Number((app.sourceHealth && app.sourceHealth.dangling && app.sourceHealth.dangling.count) || 0));
    const danglingOpen = ref(false);
    const retrying = ref(false);
    function openDangling() { danglingOpen.value = true; }
    function onDanglingDone() { refreshSummary().catch(() => { /* 刷新失败不影响核实结果 */ }); }
    async function retryDaily() {
      if (retrying.value) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      retrying.value = true;
      try {
        const r = await api.sync.retryJob('daily_sync');
        const st = (r && r.status) || 'ok';
        if (st === 'ok') notify('每日同步已完成', 'ok');
        else if (st === 'partial') notify('每日同步部分完成，失败的来源见同步结果', 'warn');
        else if (st === 'blocked') notify('环境还没就绪：请确认 Chrome 已打开并登录，且已连上内网', 'warn');
        else notify('每日同步仍未成功：' + ((r && r.detail && r.detail.reason) || '请稍后看任务记录'), 'warn');
      } catch (e) {
        notify(friendlyError(e), 'warn');
      } finally {
        retrying.value = false;
        pollAlert();
        refreshSummary().catch(() => { /* 刷新失败不打断重试结论 */ });
        bumpReload();
      }
    }
    const openKeys = computed(() => new Set(tabs.tabs.map(t => t.key)));
    // 搜索框绑定当前页签各自的搜索词
    const searchText = computed({ get: () => ((tabOf(tabs.active) || {}).search || ''), set: v => { if (tabs.active) setTabSearch(tabs.active, v); } });
    const go = (e, key) => { e.preventDefault(); openTab(key); };
    const clearSearch = () => { if (tabs.active) setTabSearch(tabs.active, ''); };
    watch(() => tabs.notice, n => { if (n) toast(`已打开页签达到上限，已自动关闭最久未用的「${n.label}」`, 'info'); });
    // 2026-12-03 P0 审计修复：侧栏「立即同步」原来只有 label，没有绑定 @click、也没接任何 write key——
    // 点击只是 WriteButton 内部 emit('click') 后被原地丢弃，看起来像"按钮失灵"。
    // 2026-12-03 P8：后端 POST /api/sync/daily 已在 3.0 独立实现（localwrite/syncDaily.js），
    // 这里按用户要求改成「勾选数据源 → 确认 → 真同步」，按钮保持 disabled + "同步中…" 直到
    // performWrite 真正 resolve/reject（不是 setTimeout 假延时）。
    // 2026-12-03 P9 §2.4：全局"操作执行中"计时（批次执行是同步长请求，切页签也看得见）
    const nowTick = ref(Date.now());
    let nowTimer = 0;
    let alertTimer = 0;
    /** 2026-12-11：每分钟只拉一次提醒（不等整页刷新），定时任务失败后侧栏能自己红起来 */
    async function pollAlert() {
      try {
        const v = await api.v3.jobAlerts(24);
        // 2026-12-28：notice 通道（凭证预演）进通知中心，不再写进侧栏红字/横幅
        if (v && Array.isArray(v.items)) ingestJobAlerts(v.items);
      } catch (e) { /* 取不到就保持原样，不打扰 */ }
    }
    const liveText = computed(() => (liveTasks.running || []).map(t => `${t.label}（已 ${taskSeconds(t, nowTick.value)} 秒）`).join('；'));
    const syncConfirm = reactive({ open: false, busy: false });
    const syncForm = reactive({ oa: true, yishui: true, ncc: false });
    function askSync() { syncConfirm.open = true; }
    const syncSources = () => ['oa', 'yishui', 'ncc'].filter(k => syncForm[k]);
    /**
     * 2026-12-10（用户要求）：同步结论不再进右下角 toast。
     * 原因：点完同步一般就走了，toast 8~15 秒自动消失，回来分不清成功还是失败。
     * 现在改成模态结果框，必须点「知道了」才关闭。
     */
    const syncResult = reactive({ open: false, tone: 'ok', title: '', when: '', summary: [], notes: [], errors: [] });
    // 2026-12-21 F3：同步结果底部下一步跳转
    const syncNext = computed(() => (syncResult.tone === 'ok'
      ? [{ label: '去看板', target: 'board' }, { label: '去今日简报', target: 'index' }]
      : [{ label: '去同步与操作台', target: 'sync' }, { label: '去异常中心', target: 'exceptions' }]));
    const SRC_LABEL = { oa: 'OA 办公系统', yishui: '易税平台', ncc: 'NCC 用友' };
    const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
    /** 完成时间文案：dateText 只做截断不认时间戳，这里自己拼 'YYYY-MM-DD HH:mm' */
    function nowText() {
      const d = new Date(); const p = x => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    /** 单源一行摘要：前半是抓取量，后半是写库量，附加项只在非零时出现 */
    function srcLine(k, r) {
      if (!r) return null;
      const parts = [];
      if (k === 'oa') {
        parts.push(`抓取 ${num(r.fetched)} 张单据（扫描 ${num(r.scanned)}，进行中 ${num(r.openInProgress)}）`);
        parts.push(`新增 ${num(r.inserted)} · 更新 ${num(r.updated)} · 未变 ${num(r.unchanged)}`);
        // 2026-12-21：滚动早停生效时标出水位（日期之前的老单不再逐页翻，7 天全量兜底）
        if (r.mode === 'since' && r.since) parts.push(`滚动早停（${r.since} 前不再翻页）`);
        if (num(r.amountChanged)) parts.push(`金额变化 ${num(r.amountChanged)}`);
        if (num(r.amountBackfilled)) parts.push(`回填金额 ${num(r.amountBackfilled)}`);
        const nos = (r.reimbInv && r.reimbInv.createdNos) || [];
        if (nos.length) parts.push(`建报销票 ${nos.length} 张`);
        if (num(r.skippedScope)) parts.push(`范围外跳过 ${num(r.skippedScope)}`);
      } else if (k === 'yishui') {
        parts.push(`抓取 ${num(r.fetched)} 行明细｜票 ${num(r.invoices)} 张`);
        parts.push(`新增 ${num(r.inserted)} · 更新 ${num(r.updated)}`);
        const link = r.link || {};
        if (num(link.created)) parts.push(`关联报账单 ${num(link.created)}`);
        if (num(r.vanished)) parts.push(`易税中已消失 ${num(r.vanished)} 张（已标记）`);
        if (num(r.vanishedClosed)) parts.push(`修正误判 ${num(r.vanishedClosed)} 张`);
        if (num(r.warnings)) parts.push(`告警 ${num(r.warnings)}`);
      } else if (k === 'ncc') {
        parts.push(`索引 ${num(r.fetched)} 张凭证`);
        parts.push(`新增 ${num(r.inserted)} · 更新 ${num(r.updated)} · 未变 ${num(r.unchanged)}`);
        parts.push(`分录 ${num(r.lines)} 行（补 ${num(r.filledVouchers)} 张）`);
        const v = r.vanished || {};
        if (num(v.marked)) parts.push(`凭证消失 ${num(v.marked)}`);
        const bad = (r.indexFailed || []).length + (r.cardsFail || []).length;
        if (bad) parts.push(`个别账簿失败 ${bad} 处（见下方明细）`);
      }
      return `${SRC_LABEL[k] || k}：${parts.join('｜')}`;
    }
    /** 把 /api/sync/daily 的返回整理成弹窗内容；不再依赖 toast 传递结论 */
    function fillSyncResult(data, err) {
      const errs = (data && data.errors) || [];
      const res = (data && data.results) || {};
      const okCount = Object.keys(res).length;
      syncResult.summary = [];
      syncResult.notes = [];
      syncResult.errors = [];
      syncResult.when = nowText();
      if (err) {
        syncResult.tone = 'danger';
        syncResult.title = '同步失败';
        syncResult.errors = [{ label: '同步请求', message: friendlyError(err), code: (err && err.code) || '', blockers: Array.isArray(err.blockers) ? err.blockers : [] }];
        syncResult.open = true;
        return;
      }
      for (const k of ['oa', 'yishui', 'ncc']) {
        const line = srcLine(k, res[k]);
        if (line) syncResult.summary.push(line);
      }
      const rc = data && data.recalc;
      if (rc) syncResult.summary.push(`状态重算 ${num(rc.docs)} 单｜变更 ${num(rc.changed)}${num(rc.closed) ? ` · 闭环 ${num(rc.closed)}` : ''}`);
      const p = data && data.parties;
      if (p) syncResult.summary.push(`销方税号补齐：查 ${num(p.checked)} 票 · 补 ${num(p.filled)} · 缺失 ${num(p.missing)}${num(p.failed) ? ` · 失败 ${num(p.failed)}` : ''}`);
      if (data && data.recalcNote) syncResult.notes.push(data.recalcNote);
      if (data && data.partiesNote) syncResult.notes.push(data.partiesNote);
      const secs = Math.round(num(data && data.elapsedMs) / 1000);
      if (secs) syncResult.notes.push(`本次耗时 ${secs} 秒`);
      if (data && data.postSync) syncResult.notes.push('后面的整理（自动采集 / 算抵扣额 / 表单发票抓取 / 借款单收款信息）还在后台继续，完成后可在任务记录里查看，不影响上面已经保存的结果。');
      if (errs.length) {
        syncResult.errors = errs.map(e => ({
          label: e.label || SRC_LABEL[e.source] || e.source || '数据源',
          message: String(e.message || '同步失败'),
          code: e.code || '',
          blockers: Array.isArray(e.blockers) ? e.blockers : [],
        }));
        syncResult.tone = okCount ? 'warn' : 'danger';
        syncResult.title = okCount ? '同步部分失败' : '同步失败';
        if (okCount) syncResult.notes.unshift('失败的来源这次没有更新；成功来源的数据已经保存，错误原因见下方。');
      } else {
        syncResult.tone = 'ok';
        syncResult.title = '同步完成';
      }
      syncResult.open = true;
    }
    async function doSync() {
      if (!syncConfirm.open || syncConfirm.busy) return;
      const sources = syncSources();
      if (!sources.length) { toast('至少勾选一个数据源', 'warn'); return; }
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      syncConfirm.busy = true;
      try {
        const data = await api.sync.daily({ apply: true, sources });
        syncConfirm.open = false;
        fillSyncResult(data, null);
      } catch (e) {
        syncConfirm.open = false;
        fillSyncResult(null, e);
      } finally {
        syncConfirm.busy = false;
        // 2026-12-11：同步一结束就刷新侧栏「上次同步」并把当前页签数据重拉一遍。
        // 原先只在启动时取一次 lastSyncAt，点完「立即同步」侧栏还是旧时间，容易被当成"本次没跑"。
        refreshSummary().catch(() => { /* 取摘要失败不影响同步结论 */ });
        bumpReload();
      }
    }
    function onKey(e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); app.palette = !app.palette; return; }
      if (app.palette) return;
      const t = tabShortcut(e);
      if (t) {
        e.preventDefault();
        if (t.action === 'close') closeTab(tabs.active);
        else if (t.action === 'next') cycleTab(1);
        else if (t.action === 'prev') cycleTab(-1);
        else if (t.action === 'nth' && tabs.tabs[t.index]) openTab(tabs.tabs[t.index].key);
        return;
      }
      if (keyAction(e) === 'search') { e.preventDefault(); if (search.value) search.value.focus(); }
    }
    onMounted(() => { window.addEventListener('keydown', onKey); window.addEventListener('click', onBookDocClick); nowTimer = setInterval(() => { nowTick.value = Date.now(); }, 1000); alertTimer = setInterval(pollAlert, 30000); });
    onBeforeUnmount(() => { window.removeEventListener('keydown', onKey); window.removeEventListener('click', onBookDocClick); clearInterval(nowTimer); clearInterval(alertTimer); });
    return { app, groups, current, route, tabs, hrefOf, ro, hint, bookLabel, badgeOf, search, searchText, clearSearch, setBook, setDensity, staleHours, isDataStale, syncText, ageText, alertText, alertTitle, alertId, pendingAlerts, ackAlert, ackAll, consistencyOpen, openConsistency, onConsistencyRepaired, freshTitle, freshStale, healthLights, dailyBlocked, danglingCount, danglingOpen, openDangling, onDanglingDone, retryDaily, retrying, openKeys, go, openTab, syncConfirm, syncForm, syncResult, askSync, doSync, liveTasks, liveText, wizardOpen, onWizardSaved, onWizardCreated, bookOpen, bookMenu, pickBook, openWizardFromMenu, syncNext };
  },
  template: `<div class="wb-shell" :data-density="app.density">
    <aside class="wb-side" data-slot="sidebar">
      <div class="wb-brand">财务工作台</div>
      <div class="wb-projbox" ref="bookMenu">
        <button type="button" class="wb-proj" aria-haspopup="listbox" :aria-expanded="bookOpen ? 'true' : 'false'" @click.stop="bookOpen = !bookOpen">
          <span class="wb-proj__cur">{{ bookLabel || app.book || '选择账套' }}</span>
          <span class="wb-proj__caret">▾</span>
        </button>
        <div v-if="bookOpen" class="wb-proj__menu" role="listbox" aria-label="切换账套">
          <button v-for="p in app.projects" :key="p.key" type="button" class="wb-proj__item" role="option" :aria-selected="p.key === app.book ? 'true' : 'false'" :data-active="p.key === app.book ? '1' : null" @click="pickBook(p.key)">
            <b>{{ p.label }}</b><small v-if="p.fullName && p.fullName !== p.label">{{ p.fullName }}</small>
          </button>
          <button type="button" class="wb-proj__new" @click="openWizardFromMenu">＋ 新建账套</button>
        </div>
      </div>
      <nav class="wb-nav" aria-label="模块">
        <template v-for="g in groups" :key="g.key">
          <div class="wb-nav__grp">{{ g.label }}</div>
          <a v-for="r in g.routes" :key="r.key" class="wb-nav__item" :href="hrefOf(r.key)" :aria-current="tabs.active === r.key ? 'page' : null" :data-open="openKeys.has(r.key) ? '1' : null" @click="go($event, r.key)">
            <span>{{ r.label }}</span>
            <span v-if="badgeOf(r.key)" class="wb-nav__n">{{ badgeOf(r.key) }}</span>
          </a>
        </template>
      </nav>
      <div class="wb-side__sync" data-slot="side-foot">
        上次同步 <b :data-stale="isDataStale ? '1' : null">{{ syncText }}</b><br>{{ ageText }}
        <div v-if="app.jobAlert" class="wb-side__alert" :data-level="app.jobAlert.level || 'warn'" :title="alertTitle" role="status">{{ alertText }}</div>
        <WriteButton label="立即同步" primary @click="askSync" />
      </div>
    </aside>
    <div class="wb-main">
      <header class="wb-top" data-slot="topbar">
        <h1 class="wb-top__title">{{ current ? current.label : '财务工作台' }}</h1>
        <span class="wb-top__crumb">{{ bookLabel }}</span>
        <label class="wb-search" :data-filtering="searchText ? '1' : null">
          <input ref="search" v-model="searchText" type="search" aria-label="搜索" placeholder="搜索单号、对方单位、金额（当前页签）">
          <button v-if="searchText" type="button" class="wb-search__clear" aria-label="清除搜索" title="清除搜索" @click="clearSearch">×</button>
          <kbd v-else>/</kbd>
        </label>
        <div class="wb-density" role="group" aria-label="密度">
          <button type="button" :aria-pressed="app.density === 'compact' ? 'true' : 'false'" @click="setDensity('compact')">紧凑</button>
          <button type="button" :aria-pressed="app.density === 'comfortable' ? 'true' : 'false'" @click="setDensity('comfortable')">舒适</button>
        </div>
        <button type="button" class="wb-top__cmd" title="命令面板" @click="app.palette = true"><kbd>Ctrl</kbd> <kbd>K</kbd></button>
        <NotificationCenter />
      </header>
      <TabBar />
      <div class="wb-banners" data-slot="banner">
        <!-- 2026-12-14：定时任务提醒常驻条 —— 不点「知道了」就一直显示（确认记录存本地） -->
        <div v-for="a in pendingAlerts" :key="alertId(a)" class="wb-banner wb-ackbar" :data-tone="a.level === 'error' ? 'danger' : (a.level === 'info' ? 'info' : 'warn')" role="alert">
          <b class="wb-ackbar__name">{{ a.label || a.jobKey }}</b>
          <span class="wb-ackbar__msg" :title="a.message">{{ a.message }}<template v-if="a.top">（{{ a.top }}）</template></span>
          <span class="wb-ackbar__time">{{ String(a.at || '').slice(5, 16) }}</span>
          <button v-if="a.jobKey === 'consistency_check'" type="button" class="wb-banner__action" @click="openConsistency">查看明细</button>
          <button type="button" class="wb-banner__action" @click="ackAlert(a)">知道了</button>
        </div>
        <div v-if="pendingAlerts.length > 1" class="wb-banner" data-tone="warn" data-banner="ack-all">
          <span class="wb-banner__text">共 {{ pendingAlerts.length }} 条未确认提醒</span>
          <button type="button" class="wb-banner__action" @click="ackAll">全部知道了</button>
        </div>
        <!-- 2026-12-14：各源数据新鲜度常驻（不依赖确认，始终可见）；2026-12-20 阶段 0：升级为三灯 + 环境未就绪/悬挂写入提示 -->
        <div class="wb-banner" :data-tone="freshStale || dailyBlocked ? 'warn' : 'info'" data-banner="freshness" role="status">
          <span class="wb-lights" :title="freshTitle">
            <span v-for="l in healthLights" :key="l.source" class="wb-light" :data-health="l.health" :title="l.reason || l.text"><i class="wb-light__dot"></i>{{ l.label }} {{ l.text }}</span>
          </span>
          <button type="button" class="wb-banner__action" @click="askSync">立即同步</button>
        </div>
        <div v-if="dailyBlocked" class="wb-banner" data-tone="warn" data-banner="env-blocked" role="status">
          <span class="wb-banner__text">每日同步已暂停：{{ dailyBlocked }}</span>
          <button type="button" class="wb-banner__action" :disabled="retrying" @click="retryDaily">{{ retrying ? '重试中…' : '我已就绪，立即重试' }}</button>
        </div>
        <div v-if="danglingCount" class="wb-banner" data-tone="danger" data-banner="dangling" role="alert">
          <span class="wb-banner__text">有 {{ danglingCount }} 条外部写入结果还没核实（可能写进去了，也可能没写）</span>
          <button type="button" class="wb-banner__action" @click="openDangling">去核实</button>
        </div>
        <StaleBanner :last-at="app.lastSyncAt" :hours="staleHours">
          <button type="button" class="wb-banner__action" @click="askSync">立即同步</button>
        </StaleBanner>
        <!-- 2026-12-03：只读横幅现在只在外部写开关关闭时为真，不再是"并行期"状态，改掉措辞 -->
        <div v-if="ro" class="wb-banner" data-tone="info" role="note" data-banner="readonly">{{ hint }}</div>
        <!-- 2026-12-03 P9：长操作执行中（切页签、关页签都不丢，完成时由发起方弹提示） -->
        <div v-if="liveTasks.running.length" class="wb-banner" data-tone="info" role="status" data-banner="live-task">
          正在执行：{{ liveText }}
        </div>
      </div>
      <main class="wb-body" data-slot="main">
        <TabPane v-for="t in tabs.tabs" :key="t.key" :tab-key="t.key" />
        <div v-if="!tabs.tabs.length" class="wb-pane wb-pane--empty">
          <div class="wb-state" data-state="empty">没有打开的页签 <button type="button" class="wb-btn" @click="openTab('index')">打开总览</button></div>
        </div>
      </main>
    </div>
    <CommandPalette />
    <Toasts />
    <ConfirmPanel :open="syncConfirm.open" title="立即同步" :action-label="syncConfirm.busy ? '同步中…' : '立即同步'" :targets="[]" :busy="syncConfirm.busy" @confirm="doSync" @cancel="syncConfirm.open = false">
      <template #extra>
        <div class="wb-syncsrc" data-slot="sync-sources">
          <label>
            <input type="checkbox" v-model="syncForm.oa" :disabled="syncConfirm.busy">
            <span>OA 办公系统</span>
          </label>
          <label>
            <input type="checkbox" v-model="syncForm.yishui" :disabled="syncConfirm.busy">
            <span>易税平台</span>
          </label>
          <label>
            <input type="checkbox" v-model="syncForm.ncc" :disabled="syncConfirm.busy">
            <span>NCC 用友（需内网）</span>
          </label>
        </div>
      </template>
    </ConfirmPanel>
    <ConsistencyPanel :open="consistencyOpen" @close="consistencyOpen = false" @repaired="onConsistencyRepaired" />
    <DanglingPanel :open="danglingOpen" @close="danglingOpen = false" @done="onDanglingDone" />
    <!-- 2026-12-10：同步结论弹窗（不再用右下角提示条：人不在页面前会错过，必须点「知道了」才关） -->
    <SyncResultPanel :open="syncResult.open" :tone="syncResult.tone" :title="syncResult.title" :summary="syncResult.summary" :notes="syncResult.notes" :errors="syncResult.errors" :when="syncResult.when" :next="syncNext" @close="syncResult.open = false" />
    <BookWizard :open="wizardOpen" @close="wizardOpen = false" @saved="onWizardSaved" @created="onWizardCreated" />
  </div>`,
};
