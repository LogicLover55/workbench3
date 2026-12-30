// 待发转账 · 单据化批次发起（P10 §2.4，2026-12-06，v2 按用户反馈重做）：以单据为主体
// （和委托付款 EntrustPay.js 同一个模式：点单据主行展开，看到的是这张单据内部拆给各个项目的
// 明细行），不是先按板块分组再看单据——同一张「社保分流情况表」常常同时含松岭/梅园/枫林/竹溪
// 多个项目的分项数据，拆散分组看会把本该一起核对的东西拆到四处。
// 结构：单据列表（去重，不分板块）→ 点开展开行（归类到板块的行，按板块标签标注项目归属，
// 月份、摘要可见）→ 勾选 → 底部悬浮工具条 → 确认框逐字输入合计 → 批次结果区。
// 挂载方式：Transfer.js 的 tab.component，data/ctx 由 _page.js 框架传入（load: () =>
// api.transfer.docs()），reload 事件触发父级刷新。
// 2026-12-18 用户第 2 条：页面骨架改成与 DataTable 页面同款——.wb-table-wrap /
// .wb-table-tools / .wb-table-scroll 包住表格（圆角边框、表头吸顶、横向滚动只发生在框内），
// 展开行不再被 .wb-table td 的 nowrap/overflow 裁掉，展开/折叠两态用底色+箭头+内嵌面板区分。
import { reactive, computed, onMounted, onBeforeUnmount, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify } from '../stores/app.js';

const money = (c) => (c == null ? '--' : (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

// 2.1 buildCsv 的「款项类别」口径：按单据类型推一个默认值，人工可在明细行改摘要但类别不单独改
// （和旧候选批次一致，类别只影响 OA 表单的下拉选项，不是财务口径的强约束）。
const KIND_OF = { SBFL: '社保费', GZ: '工资', 'GZ-LABOR': '工资', FUEL: '车辆燃油', LEASE: '车辆租赁', TRAVEL: '差旅', XCC: '差旅' };

// 2026-12-06 用户反馈：展开明细行不能只显示合计金额，分项数据也要体现（如社保分流表的
// 养老/医疗/公积金/失业/工伤）。detail 字段的真实形状来自 transferDocs.js 的
// parseSbflRows/parseFuelRows/parseLeaseRows（单位是元，这里转成分再统一用 money() 格式化）。
function extOf(r) {
  const d = (r && r.detail) || {};
  const f = (x) => (x == null ? '--' : money(Math.round(Number(x) * 100)));
  switch (r && r.type) {
    case 'SBFL': return `养老 ${f(d.pension)} ｜ 医疗 ${f(d.medical)} ｜ 公积金 ${f(d.fund)} ｜ 失业 ${f(d.unemployment)} ｜ 工伤 ${f(d.injury)}${d.maternity != null ? ' ｜ 生育 ' + f(d.maternity) : ''}`;
    case 'GZ': return `发工资单（${d.file || '明细见原表'}）`;
    case 'FUEL': return `${d.plate || ''} ${d.driver || ''} 燃油 ${f(d.fuel)} ＋ 通行 ${f(d.etc)}`;
    case 'LEASE': return `${d.mgr || ''} ${d.rentDate || ''}`;
    default: return '';
  }
}

export default {
  name: 'TransferDocBatch',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      busy: false, confirmOpen: false, confirmText: '',
      batch: null, polling: false, pollLeft: 0,
      issueDate: '', history: [], historyOpen: false, historyLoading: false,
      historyDetail: {}, historyDetailLoading: {},
      taken: new Set(),    // 已在某个批次里「成功暂存」过的行 key（docKey#rowIndex），不可再勾选
      verifyBusy: {},      // 批次 id → 正在核对 OA 草稿
      vouchered: new Map(), // 已生成凭证的行 key → {draftId, draftNo}（独立于 taken，发起转账和生成
      // 凭证是两件不冲突的事：一行可以先发起再生成凭证，也可以先生成凭证再发起，顺序不限）
      voucherBusy: false, voucherPreview: null, voucherPreviewOpen: false,
    });
    const sel = reactive({ keys: [] });            // 已勾选的行 key（docKey#rowIndex）
    const edit = reactive({ summary: {} });        // 行上可改的摘要文案
    const open = reactive({ docs: {}, inited: false });

    // 单据为主体：docs[] 本身就是去重后的单据清单（P10 §2.3 第一层已做过 D1/D2 去重），这里只
    // 挑出「至少有一行归到了板块」的单据，每张单据展开后看它自己的 rows（按 kind==='book' 过滤，
    // 一张单据的 rows 可能同时覆盖好几个项目——这正是用户要的「点开社保分流表看四个项目的数据」）。
    const docViews = computed(() => ((props.data && props.data.docs) || [])
      .map(d => ({
        docKey: d.docKey, title: d.title, period: d.period, typeLabel: d.typeLabel, createTime: d.createTime, type: d.type,
        rows: (d.rows || []).map((r, i) => ({ ...r, docKey: d.docKey, rowIndex: i, period: d.period, type: d.type }))
          .filter(r => r.kind === 'book')
          .map(r => ({ ...r, taken: st.taken.has(`${r.docKey}#${r.rowIndex}`), voucher: st.vouchered.get(`${r.docKey}#${r.rowIndex}`) || null })),
      }))
      .filter(d => d.rows.length));

    const keyOf = r => `${r.docKey}#${r.rowIndex}`;
    const isSel = r => sel.keys.includes(keyOf(r));
    const docOpen = d => !!open.docs[d.docKey];
    const rowCount = computed(() => docViews.value.reduce((s, d) => s + d.rows.length, 0));

    // 摘要预填（2026-12-18 用户要求）：项目简称 + 月份（或 X季度）+ 事由，口径由后端
    // domain/rules/transferSummary.js 算好放在 row.summaryHint 里（如「松岭10月社保」
    // 「松岭3季度燃油及高速费」「松岭9月派遣工工资」）；没有 hint 时退回原行名。
    const hintOf = r => String((r && (r.summaryHint || r.name)) || '').slice(0, 60);
    const sumVal = r => (edit.summary[keyOf(r)] !== undefined ? edit.summary[keyOf(r)] : hintOf(r));
    function ensureEdit(r) {
      const k = keyOf(r);
      if (edit.summary[k] === undefined) edit.summary[k] = hintOf(r);
    }

    const allRows = computed(() => docViews.value.flatMap(d => d.rows));
    const selectableRows = computed(() => allRows.value.filter(r => !r.taken));
    const selected = computed(() => allRows.value.filter(r => isSel(r)));
    const totalCents = computed(() => selected.value.reduce((s, r) => s + (Number(r.amountCents) || 0), 0));

    function toggleDoc(d) { if (!d.rows.length) return; open.docs[d.docKey] = !open.docs[d.docKey]; }
    function toggleRow(r) {
      if (r.taken) return;   // 已暂存成功的行不可再勾选，避免重复发起撞后端唯一约束
      const k = keyOf(r);
      const i = sel.keys.indexOf(k);
      if (i >= 0) sel.keys.splice(i, 1); else { sel.keys.push(k); ensureEdit(r); }
    }
    function selectDoc(d) {
      const rows = d.rows.filter(r => !r.taken);
      const keys = rows.map(keyOf);
      const allIn = keys.every(k => sel.keys.includes(k));
      if (allIn) sel.keys = sel.keys.filter(k => !keys.includes(k));
      else { for (const r of rows) if (!isSel(r)) { sel.keys.push(keyOf(r)); ensureEdit(r); } }
    }
    function selectAll() {
      for (const r of selectableRows.value) if (!isSel(r)) { sel.keys.push(keyOf(r)); ensureEdit(r); }
    }
    function clearSel() { sel.keys = []; }

    function askConfirm() {
      if (!selected.value.length) { toast('先勾选要发起的行', 'warn'); return; }
      st.confirmText = ''; st.confirmOpen = true;
    }

    async function submit() {
      if (st.busy) return;
      if (String(st.confirmText || '').trim() !== money(totalCents.value)) {
        toast(`确认金额不符：请输入本批合计 ${money(totalCents.value)}`, 'warn');
        return;
      }
      st.busy = true;
      try {
        const items = selected.value.map(r => ({
          docKey: r.docKey, rowIndex: r.rowIndex, boardKey: r.boardKey, boardLabel: r.boardLabel,
          payeeName: sumVal(r), amountCents: r.amountCents,
          summary: sumVal(r), month: r.monthHint || r.period, kind: KIND_OF[r.type] || '其他',
        }));
        const b = await api.transfer.docBatchCreate({ items, date: st.issueDate || null, confirm: String(st.confirmText).trim() });
        st.confirmOpen = false; sel.keys = [];
        st.batch = { id: b.batchId, status: 'pending', message: '已建立，正在接入执行…', items: [] };
        notify(`批次 ${b.batchId} 已建立（${b.itemCount} 张，合计 ¥${b.totalText}），正在接入发起…`, 'ok');
        await run(b.batchId);
      } catch (e) { toast('建批次失败：' + (e.message || e), 'danger'); }
      finally { st.busy = false; }
    }

    async function run(batchId) {
      try {
        await api.transfer.docBatchRun(batchId);
        notify(`批次 ${batchId} 已开始填表（后台跑，逐条约 30-60 秒），请保持 Chrome 开着 OA`, 'ok', 8000);
        poll(batchId);
      } catch (e) {
        toast('执行失败：' + (e.message || e), 'danger');
        if (st.batch && st.batch.id === batchId) st.batch.message = '执行未能启动：' + (e.message || e);
      }
    }

    let timer = 0;
    async function poll(batchId) {
      st.polling = true; st.pollLeft = 40;
      const tick = async () => {
        try {
          const d = await api.transfer.docBatchDetail(batchId);
          st.batch = d;
          if (d.status === 'done' || d.status === 'failed') {
            st.polling = false;
            await loadTaken();
            emit('reload');
            return;
          }
        } catch (e) { /* 批次还没收尾，继续等 */ }
        if (st.pollLeft <= 0) { st.polling = false; notify(`批次 ${batchId} 仍在执行，稍后看「历史批次」看结果`, 'warn'); return; }
        st.pollLeft -= 1;
        timer = setTimeout(tick, 4000);
      };
      timer = setTimeout(tick, 2000);
    }

    async function loadHistory() {
      st.historyLoading = true;
      try { const d = await api.transfer.docBatches(); st.history = d.items || []; }
      catch (e) { toast('历史批次读取失败：' + (e.message || e), 'danger'); }
      finally { st.historyLoading = false; }
    }
    function toggleHistory() { st.historyOpen = !st.historyOpen; if (st.historyOpen && !st.history.length) loadHistory(); }
    async function toggleHistoryDetail(h) {
      if (st.historyDetail[h.id] !== undefined) { delete st.historyDetail[h.id]; return; }
      st.historyDetailLoading[h.id] = true;
      try { st.historyDetail[h.id] = await api.transfer.docBatchDetail(h.id); }
      catch (e) { toast('批次明细读取失败：' + (e.message || e), 'danger'); }
      finally { st.historyDetailLoading[h.id] = false; }
    }
    function failReason(it) {
      if (!it.result_json) return '未知原因';
      try { return JSON.parse(it.result_json).detail || '未知原因'; } catch (e) { return '未知原因'; }
    }

    /** 汇总所有历史批次里「已成功暂存」（status==='ok'）的行 key——这些已经真实占了 OA 草稿箱
     *  的坑，不能再勾选发起；失败/待执行的行允许重新勾选（人工看过失败原因后自主决定重试）。
     *  2026-12-07 P3：status='ok' 只是 fill.js 的页面内自检回执，不等于 OA 真的存下了草稿。
     *  核对过且 verify_status='missing'（草稿箱里找不到）的行重新放开，否则用户在 OA 删掉草稿后
     *  这一行永远勾不回来，只能回 2.1 处理。未核对过（verify_status 为空）仍按已发起锁定，保守。*/
    async function loadTaken() {
      try {
        const list = await api.transfer.docBatches();
        const ids = (list.items || []).map(x => x.id);
        const taken = new Set();
        for (const id of ids) {
          try {
            const d = await api.transfer.docBatchDetail(id);
            for (const it of (d.items || [])) {
              if (it.status === 'ok' && it.verify_status !== 'missing') taken.add(`${it.doc_key}#${it.row_index}`);
            }
          } catch (e) { /* 单个批次详情读不到不影响其它批次 */ }
        }
        st.taken = taken;
      } catch (e) { /* 读不到历史批次不影响当前页面主流程，taken 集合保持上次结果 */ }
    }

    /** 2026-12-07 P3：核对这一批的明细是不是真在 OA 草稿箱里（只读 OA，写本地核对结果）。
     *  核对完 missing 的行会重新变成可勾选 —— 这正是"删了草稿还能重发"的关键一步。 */
    async function askVerify(id) {
      st.verifyBusy[id] = true;
      try {
        const r = await api.transfer.docBatchVerify(id);
        notify(`核对完成：一致 ${r.ok} 条、对不上 ${r.mismatch} 条、草稿箱里没有 ${r.missing} 条（扫描 ${r.scanned} 条）`,
          (r.missing || r.mismatch) ? 'warn' : 'ok', 8000);
        st.historyDetail[id] = await api.transfer.docBatchDetail(id);
        await loadTaken();
        emit('reload');
      } catch (e) {
        toast('核对失败：' + (e.message || e), 'danger');
      } finally { st.verifyBusy[id] = false; }
    }

    /** 已生成凭证的行（独立于批次发起状态，GET /api/transfer/docs/vouchers 只读查重）。 */
    async function loadVouchered() {
      try {
        const d = await api.transfer.vouchers();
        const m = new Map();
        for (const it of (d.items || [])) m.set(`${it.doc_key}#${it.row_index}`, { draftId: it.draft_id, draftNo: it.draft_no });
        st.vouchered = m;
      } catch (e) { /* 读不到不影响主流程 */ }
    }

    /** 生成凭证：先预演看分录，确认无误再真正落库（不涉及外部系统，风险低于发起转账，
     *  不需要逐字输入合计那套仪式性确认，但仍要先看一眼分录再点确认，避免盲点）。 */
    async function askVoucher() {
      if (!selected.value.length) { toast('先勾选要生成凭证的行', 'warn'); return; }
      const items = selected.value.map(r => ({
        docKey: r.docKey, rowIndex: r.rowIndex, boardKey: r.boardKey, boardLabel: r.boardLabel,
        summary: sumVal(r), kind: KIND_OF[r.type] || '其他', amountCents: r.amountCents, detail: r.detail || null,
      }));
      st.voucherBusy = true;
      try {
        const d = await api.transfer.voucherPreview({ items });
        st.voucherPreview = d.plans || [];
        st.voucherPreviewOpen = true;
      } catch (e) { toast('预演失败：' + (e.message || e), 'danger'); }
      finally { st.voucherBusy = false; }
    }
    async function confirmVoucher() {
      const plans = st.voucherPreview || [];
      const items = plans.map(p => ({ docKey: p.docKey, rowIndex: p.rowIndex, boardKey: p.boardKey, boardLabel: p.boardLabel, summary: p.summary, kind: p.kind, amountCents: p.amountCents, detail: (selected.value.find(r => r.docKey === p.docKey && r.rowIndex === p.rowIndex) || {}).detail || null }));
      st.voucherBusy = true;
      try {
        const d = await api.transfer.voucherGenerate({ items });
        st.voucherPreviewOpen = false;
        notify(d.hint || `已生成 ${d.count} 张凭证草稿`, d.blocked && d.blocked.length ? 'warn' : 'ok');
        await loadVouchered();
      } catch (e) { toast('生成失败：' + (e.message || e), 'danger'); }
      finally { st.voucherBusy = false; }
    }

    function initOpen() {
      if (open.inited) return;
      const d0 = docViews.value[0];
      if (d0) open.docs[d0.docKey] = true;
      open.inited = true;
    }

    onBeforeUnmount(() => { if (timer) clearTimeout(timer); });
    watch(() => props.data, () => { sel.keys = []; edit.summary = {}; initOpen(); }, { deep: false });
    onMounted(() => { loadTaken(); loadVouchered(); initOpen(); st.issueDate = new Date().toLocaleDateString('sv-SE'); });

    return {
      docViews, keyOf, isSel, docOpen, toggleDoc, toggleRow, selectDoc, selectAll, selectableRows, clearSel,
      selected, totalCents, edit, st, askConfirm, submit, run, toggleHistory, loadHistory, toggleHistoryDetail, failReason, money, extOf,
      askVoucher, confirmVoucher, askVerify, hintOf, sumVal, rowCount,
    };
  },
  template: `<div class="wb-ep-page" data-view="transfer-doc-batch">
  <div v-if="st.historyOpen" class="wb-ep-subcard">
    <div class="wb-ep-panel__bar">
      <span class="wb-ep-panel__title">历史批次</span>
      <span class="wb-ep-grow"></span>
      <span class="wb-ep-muted">共 {{ st.history.length }} 批</span>
    </div>
    <p v-if="st.historyLoading" class="wb-ep-panel__empty">加载中…</p>
    <div v-else class="wb-ep-panel__scroll">
      <table class="wb-table wb-ep-docs wb-ep-history">
        <thead><tr>
          <th class="wb-ep-c-open"></th><th>批次</th><th class="wb-ep-c-time">时间</th>
          <th class="wb-ep-c-rows wb-ep-r">条数</th><th class="wb-ep-c-rows wb-ep-r">成功</th><th class="wb-ep-c-rows wb-ep-r">失败</th>
          <th class="wb-ep-c-amt wb-ep-r">合计</th><th class="wb-ep-c-state">状态</th>
        </tr></thead>
        <tbody>
          <tr v-if="!st.history.length"><td colspan="8" class="wb-table-empty">暂无历史批次</td></tr>
          <template v-for="h in st.history" :key="h.id">
            <tr class="wb-row wb-ep-docrow" :data-open="st.historyDetail[h.id] !== undefined ? '1' : null" @click="toggleHistoryDetail(h)">
              <td class="wb-ep-c-open"><span class="wb-ep-caret" :data-open="st.historyDetail[h.id] !== undefined ? '1' : null"></span></td>
              <td class="wb-ep-docno">{{ h.id }}</td><td>{{ h.started_at }}</td><td class="wb-ep-r wb-mono">{{ h.item_count }}</td>
              <td class="wb-ep-r wb-mono">{{ h.okCount }}</td><td class="wb-ep-r wb-mono">{{ h.failedCount }}</td><td class="wb-money wb-ep-r">¥{{ h.totalText }}</td>
              <td>{{ h.status === 'done' ? '已完成' : (h.status === 'failed' ? '失败' : (h.status === 'running' ? '执行中' : '待执行')) }}</td>
            </tr>
            <tr v-if="st.historyDetail[h.id] !== undefined" :key="h.id + '-detail'">
              <td colspan="8" class="wb-ep-expandcell">
                <div class="wb-ep-panel">
                  <div class="wb-ep-panel__bar">
                    <span class="wb-ep-panel__title">批次 {{ h.id }} 明细</span>
                    <span class="wb-ep-grow"></span>
                    <button type="button" class="wb-btn" :disabled="st.verifyBusy[h.id]" @click.stop="askVerify(h.id)">
                      {{ st.verifyBusy[h.id] ? '核对中…' : '核对 OA 草稿' }}
                    </button>
                  </div>
                  <p v-if="st.historyDetailLoading[h.id]" class="wb-ep-panel__empty">加载中…</p>
                  <template v-else>
                    <p class="wb-ep-panel__note">「成功」仅表示自动填表成功，不代表 OA 已存下草稿；以右侧 OA 核对为准。</p>
                    <div class="wb-ep-panel__scroll">
                      <table class="wb-table wb-ep-rows wb-ep-rows--history">
                        <thead><tr><th>收款/摘要</th><th class="wb-ep-c-num wb-ep-r">金额</th><th class="wb-ep-c-state">状态</th><th>结果</th><th class="wb-ep-c-verify">OA 核对</th></tr></thead>
                        <tbody>
                          <tr v-for="it in ((st.historyDetail[h.id]||{}).items||[])" :key="it.id">
                            <td>{{ it.payee_name }}</td>
                            <td class="wb-money wb-ep-r">¥{{ it.amountText }}</td>
                            <td>{{ it.status === 'ok' ? '成功' : (it.status === 'failed' ? '失败' : '待执行') }}</td>
                            <td>
                              <span v-if="it.status === 'ok'" class="wb-ep-muted">OA 单号 {{ it.draft_no }}</span>
                              <span v-else-if="it.status === 'failed'" class="wb-ep-block">{{ failReason(it) }}</span>
                            </td>
                            <td>
                              <span v-if="it.verify_status === 'ok'" class="wb-ep-ok">一致</span>
                              <span v-else-if="it.verify_status === 'mismatch'" class="wb-ep-block" :title="it.verify_title || ''">标题对不上</span>
                              <span v-else-if="it.verify_status === 'missing'" class="wb-ep-block">草稿箱没有（可重发）</span>
                              <span v-else class="wb-ep-muted">未核对</span>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </template>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </div>

  <div class="wb-table-wrap">
    <div class="wb-table-tools">
      <span class="wb-table-count">{{ docViews.length }} 张单据 · 已归类待发 {{ rowCount }} 行</span>
      <button type="button" class="wb-btn" @click="toggleHistory">{{ st.historyOpen ? '收起历史批次' : '历史批次' }}</button>
      <button type="button" class="wb-btn" v-if="selectableRows.length" @click="selectAll">全选可发行</button>
    </div>
    <div class="wb-table-scroll wb-ep-scroll">
      <table class="wb-table wb-ep-docs">
        <thead>
          <tr>
            <th class="wb-ep-c-open"></th>
            <th class="wb-ep-c-month">月份</th>
            <th>单据标题</th>
            <th class="wb-ep-c-type">类型</th>
            <th class="wb-ep-c-rows wb-ep-r">行数</th>
            <th class="wb-ep-c-amt wb-ep-r">合计</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!docViews.length"><td colspan="6" class="wb-table-empty">当前没有已归类到板块的待发转账单据</td></tr>
          <template v-for="d in docViews" :key="d.docKey">
            <tr class="wb-row wb-ep-docrow" :data-open="docOpen(d) ? '1' : null" @click="toggleDoc(d)">
              <td class="wb-ep-c-open"><span class="wb-ep-caret" :data-open="docOpen(d) ? '1' : null"></span></td>
              <td class="wb-mono">{{ d.period || '--' }}</td>
              <td :title="d.title"><div class="wb-cell-main">{{ d.title }}</div></td>
              <td>{{ d.typeLabel }}</td>
              <td class="wb-ep-r wb-mono">{{ d.rows.length }}</td>
              <td class="wb-money wb-ep-r">¥{{ money(d.rows.reduce((s,r)=>s+(r.amountCents||0),0)) }}</td>
            </tr>
            <tr v-if="docOpen(d)" :key="d.docKey + '-rows'">
              <td colspan="6" class="wb-ep-expandcell">
                <div class="wb-ep-panel">
                  <div class="wb-ep-panel__bar">
                    <span class="wb-ep-panel__title">单据明细 · {{ d.rows.length }} 行</span>
                    <span class="wb-ep-grow"></span>
                    <button type="button" class="wb-btn" @click.stop="selectDoc(d)">本单全选/取消</button>
                  </div>
                  <div class="wb-ep-panel__scroll">
                    <table class="wb-table wb-ep-rows wb-ep-rows--transfer">
                      <thead><tr>
                        <th class="wb-ep-c-chk"></th><th class="wb-ep-c-proj">项目</th><th>行内容</th>
                        <th class="wb-ep-c-num wb-ep-r">金额</th><th class="wb-ep-c-sum">摘要（可改）</th>
                      </tr></thead>
                      <tbody>
                        <tr v-for="r in d.rows" :key="keyOf(r)" :data-taken="r.taken ? '1' : null">
                          <td><input type="checkbox" :checked="isSel(r)" :disabled="r.taken" @change="toggleRow(r)" /></td>
                          <td class="wb-ep-proj">{{ r.boardLabel }}</td>
                          <td class="wb-ep-name">
                            {{ r.name }}<span v-if="r.taken" class="wb-ep-muted"> · 已暂存进 OA 草稿箱，不能重复发起</span>
                            <div v-if="extOf(r)" class="wb-ep-sub">{{ extOf(r) }}</div>
                            <div v-if="r.voucher" class="wb-ep-sub">已生成凭证草稿 {{ r.voucher.draftNo }}</div>
                          </td>
                          <td class="wb-money wb-ep-r">¥{{ money(r.amountCents) }}</td>
                          <td class="wb-ep-sumcell"><input class="wb-ep-sum" :value="sumVal(r)" :disabled="!isSel(r)" :title="sumVal(r)" @click.stop @input="edit.summary[keyOf(r)] = $event.target.value" /></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </div>

  <div class="wb-ep-footbar" v-if="selected.length">
    <span>已选 <b>{{ selected.length }}</b> 行</span>
    <span class="wb-ep-total">合计 ¥{{ money(totalCents) }}</span>
    <label class="wb-ep-muted">发起日期：<input type="date" class="wb-confirm__input" v-model="st.issueDate" @click.stop /></label>
    <span class="wb-ep-grow"></span>
    <button type="button" class="wb-btn" @click="clearSel">清空</button>
    <button type="button" class="wb-btn" :disabled="st.voucherBusy" @click="askVoucher">生成凭证</button>
    <button type="button" class="wb-btn" data-variant="primary" :disabled="st.busy" @click="askConfirm">发起 {{ selected.length }} 行（暂存草稿）</button>
  </div>

  <div v-if="st.batch" class="wb-ep-result">
    <div class="wb-ep-result__row">
      <b>批次 {{ st.batch.id }}</b>
      <span>{{ st.batch.status === 'done' ? '已完成' : (st.batch.status === 'failed' ? '失败' : '执行中') }}</span>
      <span v-if="st.batch.message">{{ st.batch.message }}</span>
      <span v-if="st.polling" class="wb-ep-muted">轮询中…（{{ st.pollLeft }}）</span>
    </div>
    <div v-for="it in (st.batch.items||[])" :key="it.id" class="wb-ep-result__row">
      <span class="wb-ep-muted">{{ it.payee_name }}</span>
      <span class="wb-money">¥{{ it.amountText }}</span>
      <span v-if="it.status === 'ok'" class="wb-ep-muted">已暂存 OA 单号 {{ it.draft_no }}</span>
      <span v-else-if="it.status === 'pending'" class="wb-ep-muted">执行中…</span>
      <span v-else class="wb-ep-block">失败：{{ failReason(it) }}</span>
    </div>
  </div>

  <div v-if="st.confirmOpen" class="wb-ep-mask" @click.self="st.confirmOpen = false">
    <div class="wb-ep-modal" role="alertdialog" aria-modal="true" aria-label="确认发起" data-size="narrow">
      <div class="wb-ep-modal__head"><span class="wb-ep-modal__title">确认发起</span></div>
      <div class="wb-ep-modal__body">
        <p>将把 <b>{{ selected.length }}</b> 行暂存进 OA 草稿箱（逐条自动填表），合计 <b class="wb-ep-total">¥{{ money(totalCents) }}</b>。</p>
        <p class="wb-ep-warn">只暂存到草稿箱，不提交。</p>
        <label class="wb-confirm__field"><span>发起日期</span><input type="date" class="wb-confirm__input" v-model="st.issueDate" /></label>
        <ul class="wb-ep-list">
          <li v-for="r in selected" :key="'c' + keyOf(r)">{{ r.boardLabel }} · {{ sumVal(r) }} · ¥{{ money(r.amountCents) }}</li>
        </ul>
        <label class="wb-confirm__field"><span>逐字输入本批合计（{{ money(totalCents) }}）确认</span><input class="wb-confirm__input" v-model="st.confirmText" /></label>
      </div>
      <div class="wb-ep-modal__foot">
        <span class="wb-ep-modal__grow"></span>
        <button type="button" class="wb-btn" @click="st.confirmOpen = false">取消</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="st.busy" @click="submit">{{ st.busy ? '执行中…' : '确认发起' }}</button>
      </div>
    </div>
  </div>

  <div v-if="st.voucherPreviewOpen" class="wb-ep-mask" @click.self="st.voucherPreviewOpen = false">
    <div class="wb-ep-modal" role="alertdialog" aria-modal="true" aria-label="生成凭证" data-size="narrow">
      <div class="wb-ep-modal__head"><span class="wb-ep-modal__title">生成凭证草稿</span></div>
      <div class="wb-ep-modal__body">
        <p class="wb-ep-warn">只生成草稿，不写 NCC。</p>
        <div v-for="p in (st.voucherPreview||[])" :key="p.docKey + '#' + p.rowIndex">
          <p><b>{{ p.boardLabel }}</b> · {{ p.summary }} · ¥{{ p.amountText }} · 模板：{{ p.templateLabel || '未命中' }}</p>
          <p v-if="p.blockers && p.blockers.length" class="wb-ep-block">{{ p.blockers.map(b => b.message).join('；') }}</p>
          <ul v-else class="wb-ep-list">
            <li v-for="(l, i) in (p.lines||[])" :key="i">{{ l.side === 'debit' ? '借' : '贷' }} {{ l.subjectCode }} {{ l.subjectName }} ¥{{ money(l.amountCents) }}</li>
          </ul>
          <p v-if="p.warnings && p.warnings.length" class="wb-ep-muted">{{ p.warnings.map(w => w.message).join('；') }}</p>
        </div>
      </div>
      <div class="wb-ep-modal__foot">
        <span class="wb-ep-modal__grow"></span>
        <button type="button" class="wb-btn" @click="st.voucherPreviewOpen = false">取消</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="st.voucherBusy || !(st.voucherPreview||[]).some(p => !p.blockers || !p.blockers.length)" @click="confirmVoucher">{{ st.voucherBusy ? '生成中…' : '确认生成' }}</button>
      </div>
    </div>
  </div>
</div>`,
};
