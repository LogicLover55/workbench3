// 项目维护 / 合同档案（2026-12-20 阶段 3）—— 左侧「项目资金 · 项目维护」
// 一账套一条档案：基本信息 / 合同金额（设备13%·建安9%·其他6% 价税分离）/ 安措费（含已支付·已使用跟踪）/ 工期 /
// 付款节点 / 合同付款比例 / 保证金 / 目标成本（选填）。每次保存版本 +1 并留历史快照，可对比、可恢复。
// 派生值（税额 / 节点金额 / 保证金金额 / 总日历天数）前端即时算（与后端同一口径，保存以后端为准）。
import { reactive, ref, computed, watch, onMounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, writeInfo, toast, notify, friendlyError } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';
import { yuan } from '../lib/format.js';
import FixHint from './FixHint.js';

const pad = n => String(n).padStart(2, '0');
const y = c => (c == null || c === '' ? '' : (Number(c) / 100).toFixed(2));
const pct = bp => (bp == null || bp === '' ? '' : (Number(bp) / 100).toFixed(2));
const toCents = s => { const t = String(s == null ? '' : s).replace(/[,，\s]/g, ''); if (!t) return 0; const n = Number(t); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const toBp = s => { const t = String(s == null ? '' : s).replace(/[,，%\s]/g, ''); if (!t) return 0; const n = Number(t); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const taxOf = (excl, bp) => Math.round((Number(excl) || 0) * (Number(bp) || 0) / 10000);
const exclFromIncl = (incl, bp) => Math.round((Number(incl) || 0) * 10000 / (10000 + (Number(bp) || 0)));
const days = (a, b) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(a || '') || !/^\d{4}-\d{2}-\d{2}$/.test(b || '')) return null; const x = Date.parse(a + 'T00:00:00Z'), z = Date.parse(b + 'T00:00:00Z'); if (!Number.isFinite(x) || !Number.isFinite(z)) return null; return Math.round((z - x) / 86400000) + 1; };

const EMPTY = {
  projectName: '', projectShort: '', projectCode: '', contractNo: '', contractName: '', contractType: '施工总承包',
  ownerUnit: '', ownerTaxNo: '', contractor: '', location: '', pmName: '', signDate: '', taxMethod: 'general', status: 'building',
  contractInclCents: 0,
  equipExclCents: 0, equipRateBp: 1300, equipTaxCents: 0, equipManual: false,
  buildExclCents: 0, buildRateBp: 900, buildTaxCents: 0, buildManual: false,
  otherExclCents: 0, otherRateBp: 600, otherTaxCents: 0, otherManual: false,
  safetyInclCents: 0, safetyExclCents: 0, safetyManual: false, safetyPaidCents: 0, safetyUsedCents: 0, safetyAutoAt: '',
  planStart: '', planEnd: '', durationDays: 0, durationManual: false, actualStart: '', actualEnd: '', durationNote: '',
  paymentNodes: [], progressPayBp: 0, prepayRecover: 'none', prepayRecoverNote: '',
  retentionBp: 0, retentionCents: 0, retentionManual: false, defectMonths: 0, retentionRelease: '',
  migrantBp: 0, migrantCents: 0, migrantManual: false, migrantMode: 'cash', migrantNote: '',
  perfBp: 0, perfCents: 0, perfManual: false, perfForm: 'cash', perfRefundNote: '',
  targetCostCents: null, note: '',
};

export default {
  name: 'ProjectProfile',
  components: { FixHint },
  props: { data: { default: null }, ctx: { type: Object, default: () => ({}) } },
  setup(props) {
    const book = computed(() => (props.ctx && props.ctx.book) || app.book || '');
    const bookLabel = computed(() => { const p = app.projects.find(x => x.key === book.value); return p ? p.label : book.value; });
    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint || '');

    const f = reactive(JSON.parse(JSON.stringify(EMPTY)));
    const meta = reactive({ exists: false, version: 0, updatedAt: '', updatedBy: '', historyCount: 0 });
    const history = ref([]);
    const loading = ref(false);
    const saving = ref(false);
    const err = ref('');
    const errCode = ref('');
    const warnings = ref([]);
    const confirmRestore = ref(null);

    function assign(p) {
      Object.assign(f, JSON.parse(JSON.stringify(EMPTY)));
      if (p) for (const k of Object.keys(EMPTY)) if (p[k] !== undefined && p[k] !== null) f[k] = p[k];
      if (!Array.isArray(f.paymentNodes)) f.paymentNodes = [];
    }

    async function load() {
      if (!book.value) return;
      loading.value = true; err.value = ''; errCode.value = ''; confirmRestore.value = null;
      try {
        const r = await api.project.get(book.value);
        if (r && r.profile) { assign(r.profile); meta.exists = true; meta.version = r.version; meta.updatedAt = r.updatedAt || ''; meta.updatedBy = r.updatedBy || ''; meta.historyCount = r.historyCount || 0; warnings.value = (r.checks && r.checks.warnings) || []; }
        else { assign(null); meta.exists = false; meta.version = 0; meta.updatedAt = ''; meta.historyCount = 0; warnings.value = []; }
        const h = await api.project.history(book.value);
        history.value = (h && h.items) || [];
      } catch (e) { err.value = (e && e.message) || '加载失败'; errCode.value = (e && e.code) || ''; }
      finally { loading.value = false; }
    }

    function onMoney(key, e) { const v = toCents(e.target.value); f[key] = Number.isFinite(v) ? v : 0; if (key.endsWith('ExclCents')) { const pre = key.replace('ExclCents', ''); f[pre + 'Manual'] = false; } if (key === 'safetyInclCents') f.safetyManual = false; }
    function onTax(key, e) { const v = toCents(e.target.value); f[key] = Number.isFinite(v) ? v : 0; f[key.replace('TaxCents', 'Manual')] = true; }
    function onBp(key, e) { const v = toBp(e.target.value); f[key] = Number.isFinite(v) ? v : 0; if (key === 'retentionBp') f.retentionManual = false; if (key === 'migrantBp') f.migrantManual = false; if (key === 'perfBp') f.perfManual = false; }
    function onManualMoney(key, e) { const v = toCents(e.target.value); f[key] = Number.isFinite(v) ? v : 0; const m = key.replace('Cents', 'Manual'); if (m in f) f[m] = true; }

    const d = computed(() => {
      const eqTax = f.equipManual ? f.equipTaxCents : taxOf(f.equipExclCents, f.equipRateBp);
      const bdTax = f.buildManual ? f.buildTaxCents : taxOf(f.buildExclCents, f.buildRateBp);
      const otTax = f.otherManual ? f.otherTaxCents : taxOf(f.otherExclCents, f.otherRateBp);
      const eqIncl = f.equipExclCents + eqTax, bdIncl = f.buildExclCents + bdTax, otIncl = f.otherExclCents + otTax;
      const partsIncl = eqIncl + bdIncl + otIncl;
      const contractIncl = f.contractInclCents || 0;
      const safetyExcl = f.safetyManual ? f.safetyExclCents : exclFromIncl(f.safetyInclCents, f.buildRateBp);
      const autoDays = days(f.planStart, f.planEnd);
      const durDays = f.durationManual ? f.durationDays : (autoDays != null && autoDays > 0 ? autoDays : 0);
      const nodes = f.paymentNodes.map(n => ({ ...n, auto: Math.round(contractIncl * (Number(n.pctBp) || 0) / 10000) }));
      const nodesPct = nodes.reduce((a, n) => a + (Number(n.pctBp) || 0), 0);
      const nodesAmt = nodes.reduce((a, n) => a + (n.manual ? (Number(n.amountCents) || 0) : n.auto), 0);
      return {
        eqTax, bdTax, otTax, eqIncl, bdIncl, otIncl, partsIncl, diff: partsIncl - contractIncl,
        contractExcl: f.equipExclCents + f.buildExclCents + f.otherExclCents,
        contractTax: eqTax + bdTax + otTax,
        safetyExcl, safetyBalance: (f.safetyInclCents || 0) - (f.safetyUsedCents || 0),
        durDays, autoDays,
        nodes, nodesPct, nodesAmt, nodesDiff: nodesAmt - contractIncl,
        retentionAuto: Math.round(contractIncl * (f.retentionBp || 0) / 10000),
        retention: f.retentionManual ? (f.retentionCents || 0) : Math.round(contractIncl * (f.retentionBp || 0) / 10000),
        migrantAuto: Math.round(contractIncl * (f.migrantBp || 0) / 10000),
        migrant: f.migrantManual ? (f.migrantCents || 0) : Math.round(contractIncl * (f.migrantBp || 0) / 10000),
        perfAuto: Math.round(contractIncl * (f.perfBp || 0) / 10000),
        perf: f.perfManual ? (f.perfCents || 0) : Math.round(contractIncl * (f.perfBp || 0) / 10000),
      };
    });
    const localErrors = computed(() => {
      const out = [];
      if (!f.projectName.trim()) out.push('项目名称必填');
      if (!f.projectShort.trim()) out.push('项目简称必填');
      if (!f.ownerUnit.trim()) out.push('建设单位（业主）必填');
      if (!f.planStart) out.push('计划开工日期必填');
      if (!f.planEnd) out.push('计划竣工日期必填');
      if (d.value.diff !== 0) out.push(`分项合计 ¥${yuan(d.value.partsIncl)} ≠ 合同总金额 ¥${yuan(f.contractInclCents)}，差 ¥${yuan(d.value.diff)}`);
      return out;
    });

    function addNode() { if (f.paymentNodes.length >= 10) { toast('付款节点最多 10 行', 'warn'); return; } f.paymentNodes.push({ name: '', pctBp: 0, cond: '', amountCents: 0, manual: false }); }
    function removeNode(i) { f.paymentNodes.splice(i, 1); }
    function onNodePct(i, e) { const v = toBp(e.target.value); f.paymentNodes[i].pctBp = Number.isFinite(v) ? v : 0; f.paymentNodes[i].manual = false; }
    function onNodeAmt(i, e) { const v = toCents(e.target.value); f.paymentNodes[i].amountCents = Number.isFinite(v) ? v : 0; f.paymentNodes[i].manual = true; }

    function payload() {
      const p = JSON.parse(JSON.stringify(f));
      p.paymentNodes = d.value.nodes.map(n => ({ name: n.name, pctBp: Number(n.pctBp) || 0, cond: n.cond || '', amountCents: n.manual ? (Number(n.amountCents) || 0) : n.auto, manual: !!n.manual }));
      if (!f.equipManual) p.equipTaxCents = d.value.eqTax;
      if (!f.buildManual) p.buildTaxCents = d.value.bdTax;
      if (!f.otherManual) p.otherTaxCents = d.value.otTax;
      if (!f.safetyManual) p.safetyExclCents = d.value.safetyExcl;
      if (!f.durationManual) p.durationDays = d.value.durDays;
      if (!f.retentionManual) p.retentionCents = d.value.retentionAuto;
      if (!f.migrantManual) p.migrantCents = d.value.migrantAuto;
      if (!f.perfManual) p.perfCents = d.value.perfAuto;
      return p;
    }

    async function save() {
      if (saving.value) return;
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      saving.value = true; err.value = ''; errCode.value = '';
      try {
        const body = Object.assign({ book: book.value, baseVersion: meta.exists ? meta.version : 0, operator: 'web' }, payload());
        const r = await api.project.save(body);
        toast(`已保存（第 ${r.version} 版）` + (r.warnings && r.warnings.length ? `，有 ${r.warnings.length} 条提示` : ''), 'ok');
        await load();
      } catch (e) {
        err.value = friendlyError(e);
        errCode.value = (e && e.code) || '';
        const bs = e && Array.isArray(e.blockers) ? e.blockers : null;
        if (bs && bs.length) err.value = bs.join('；');
        notify('保存未成功：' + err.value, 'warn');
      } finally { saving.value = false; }
    }

    async function doRestore(version) {
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      try {
        const r = await api.project.restore({ book: book.value, version, operator: 'web' });
        toast(`已按第 ${version} 版恢复，生成第 ${r.version} 版`, 'ok');
        confirmRestore.value = null;
        await load();
      } catch (e) { toast(friendlyError(e), 'warn'); }
    }

    async function doSafetyFill() {
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      try {
        const r = await api.project.safetyFill({ book: book.value });
        if (!r.matchedRows) { toast(r.note || '序时账里没有匹配到安措费分录，请手工填写', 'warn'); return; }
        f.safetyPaidCents = r.paidCents; f.safetyUsedCents = r.usedCents; f.safetyAutoAt = r.at;
        toast(`已从序时账带入：已支付 ${yuan(r.paidCents)} · 已使用 ${yuan(r.usedCents)}（${r.matchedRows} 行），请核对后点保存`, 'ok');
      } catch (e) { toast(friendlyError(e), 'warn'); }
    }

    const changedFieldsText = it => (it.changedFields || []).slice(0, 6).join('、') + ((it.changedFields || []).length > 6 ? ` 等 ${it.changedFields.length} 项` : '');
    const statusText = { building: '建设中', done: '已完工', settling: '结算中', warranty: '质保期' };
    const taxMethodText = { general: '一般计税', simple: '简易计税' };

    watch(() => book.value, () => { load(); });
    onMounted(load);

    return {
      book, bookLabel, ro, hint, f, meta, history, loading, saving, err, errCode, warnings, confirmRestore, d, localErrors,
      y, pct, yuan, onMoney, onTax, onBp, onManualMoney, addNode, removeNode, onNodePct, onNodeAmt, save, doRestore, doSafetyFill,
      changedFieldsText, statusText, taxMethodText, load,
    };
  },
  template: `<div class="wb-pp" data-project-profile>
    <div class="wb-pp__head">
      <div>
        <h3 class="wb-pp__title">{{ bookLabel }} · 合同档案</h3>
        <p class="wb-pp__sub">
          <template v-if="meta.exists">第 {{ meta.version }} 版 · 最近更新 {{ meta.updatedAt }}（{{ meta.updatedBy || '本机' }}） · 历史 {{ meta.historyCount }} 版</template>
          <template v-else>还没有档案</template>
        </p>
      </div>
      <div class="wb-pp__acts">
        <button type="button" class="wb-btn" :disabled="loading" @click="load">刷新</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="saving || ro" :title="ro ? hint : null" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
      </div>
    </div>
    <p v-if="err" class="wb-pp__err">{{ err }}</p>
    <FixHint v-if="err && errCode" :code="errCode" />
    <ul v-if="localErrors.length" class="wb-pp__checks" data-tone="danger"><li v-for="(x, i) in localErrors" :key="i">{{ x }}</li></ul>
    <ul v-if="warnings.length" class="wb-pp__checks" data-tone="warn"><li v-for="(x, i) in warnings" :key="i">{{ x }}</li></ul>

    <section class="wb-pp__card">
      <h4>基本信息</h4>
      <div class="wb-pp__grid">
        <label><span>项目名称 *</span><input v-model="f.projectName" type="text"></label>
        <label><span>项目简称 *</span><input v-model="f.projectShort" type="text"></label>
        <label><span>项目编号</span><input v-model="f.projectCode" type="text"></label>
        <label><span>合同编号</span><input v-model="f.contractNo" type="text"></label>
        <label><span>合同名称</span><input v-model="f.contractName" type="text"></label>
        <label><span>合同类型</span><select v-model="f.contractType"><option>施工总承包</option><option>工程总承包</option><option>设备采购</option><option>其他</option></select></label>
        <label><span>建设单位（业主）*</span><input v-model="f.ownerUnit" type="text"></label>
        <label><span>业主纳税人识别号</span><input v-model="f.ownerTaxNo" type="text"></label>
        <label><span>承包方 / 联合体成员</span><input v-model="f.contractor" type="text"></label>
        <label><span>项目地点</span><input v-model="f.location" type="text"></label>
        <label><span>项目经理</span><input v-model="f.pmName" type="text"></label>
        <label><span>合同签订日期</span><input v-model="f.signDate" type="date"></label>
        <label><span>计税方式</span><select v-model="f.taxMethod"><option value="general">一般计税</option><option value="simple">简易计税</option></select></label>
        <label><span>项目状态</span><select v-model="f.status"><option v-for="(t, k) in statusText" :key="k" :value="k">{{ t }}</option></select></label>
      </div>
    </section>

    <section class="wb-pp__card">
      <h4>合同金额（价税分离）</h4>
      <div class="wb-pp__kpis">
        <div class="wb-pp__kpi"><span>合同总金额（价税合计）</span><b>{{ yuan(f.contractInclCents) }}</b></div>
        <div class="wb-pp__kpi"><span>不含税合计</span><b>{{ yuan(d.contractExcl) }}</b></div>
        <div class="wb-pp__kpi"><span>税额合计</span><b>{{ yuan(d.contractTax) }}</b></div>
        <div class="wb-pp__kpi" :data-tone="d.diff ? 'danger' : 'ok'"><span>分项合计</span><b>{{ yuan(d.partsIncl) }}</b><em v-if="d.diff">差 {{ yuan(d.diff) }}</em></div>
      </div>
      <div class="wb-pp__grid">
        <label><span>合同总金额（价税合计，元）*</span><input type="text" inputmode="decimal" :value="y(f.contractInclCents)" @change="onMoney('contractInclCents', $event)"></label>
      </div>
      <table class="wb-pp__table">
        <thead><tr><th>分项</th><th>税率 %</th><th>不含税金额（元）</th><th>税额（元）</th><th>价税合计（元）</th></tr></thead>
        <tbody>
          <tr>
            <td>设备</td>
            <td><input type="text" inputmode="decimal" :value="pct(f.equipRateBp)" @change="onBp('equipRateBp', $event)"></td>
            <td><input type="text" inputmode="decimal" :value="y(f.equipExclCents)" @change="onMoney('equipExclCents', $event)"></td>
            <td><input type="text" inputmode="decimal" :value="y(d.eqTax)" @change="onTax('equipTaxCents', $event)"><small v-if="f.equipManual">手工</small></td>
            <td>{{ yuan(d.eqIncl) }}</td>
          </tr>
          <tr>
            <td>建安</td>
            <td><input type="text" inputmode="decimal" :value="pct(f.buildRateBp)" @change="onBp('buildRateBp', $event)"></td>
            <td><input type="text" inputmode="decimal" :value="y(f.buildExclCents)" @change="onMoney('buildExclCents', $event)"></td>
            <td><input type="text" inputmode="decimal" :value="y(d.bdTax)" @change="onTax('buildTaxCents', $event)"><small v-if="f.buildManual">手工</small></td>
            <td>{{ yuan(d.bdIncl) }}</td>
          </tr>
          <tr>
            <td>其他</td>
            <td><input type="text" inputmode="decimal" :value="pct(f.otherRateBp)" @change="onBp('otherRateBp', $event)"></td>
            <td><input type="text" inputmode="decimal" :value="y(f.otherExclCents)" @change="onMoney('otherExclCents', $event)"></td>
            <td><input type="text" inputmode="decimal" :value="y(d.otTax)" @change="onTax('otherTaxCents', $event)"><small v-if="f.otherManual">手工</small></td>
            <td>{{ yuan(d.otIncl) }}</td>
          </tr>
        </tbody>
      </table>
      <h4>安措费（含在合同总价内）</h4>
      <div class="wb-pp__grid">
        <label><span>合同安措费（含税，元）</span><input type="text" inputmode="decimal" :value="y(f.safetyInclCents)" @change="onMoney('safetyInclCents', $event)"></label>
        <label><span>安措费（不含税，元）</span><input type="text" inputmode="decimal" :value="y(d.safetyExcl)" @change="onManualMoney('safetyExclCents', $event)"></label>
        <label><span>累计已支付（元）</span><input type="text" inputmode="decimal" :value="y(f.safetyPaidCents)" @change="onMoney('safetyPaidCents', $event)"></label>
        <label><span>累计已使用（元）</span><input type="text" inputmode="decimal" :value="y(f.safetyUsedCents)" @change="onMoney('safetyUsedCents', $event)"></label>
        <label><span>余额（自动 = 合同 − 已使用）</span><input type="text" :value="yuan(d.safetyBalance)" disabled></label>
      </div>
      <div class="wb-pp__row">
        <button type="button" class="wb-btn" :disabled="ro" :title="ro ? hint : null" @click="doSafetyFill">从序时账带入已支付 / 已使用</button>
        <span class="wb-pp__hint">{{ f.safetyAutoAt ? '最近带入：' + f.safetyAutoAt : '未带入过' }}</span>
      </div>
    </section>

    <section class="wb-pp__card">
      <h4>工期</h4>
      <div class="wb-pp__grid">
        <label><span>计划开工日期 *</span><input v-model="f.planStart" type="date"></label>
        <label><span>计划竣工日期 *</span><input v-model="f.planEnd" type="date"></label>
        <label><span>总日历天数（自动）</span><input type="number" :value="d.durDays" @change="f.durationManual = true; f.durationDays = Number($event.target.value) || 0"><small v-if="f.durationManual">手工（自动算 {{ d.autoDays == null ? '--' : d.autoDays }} 天）</small></label>
        <label><span>实际开工日期</span><input v-model="f.actualStart" type="date"></label>
        <label><span>实际竣工日期</span><input v-model="f.actualEnd" type="date"></label>
        <label><span>工期顺延 / 说明</span><input v-model="f.durationNote" type="text"></label>
      </div>
    </section>

    <section class="wb-pp__card">
      <h4>付款条款 · 付款节点（最多 10 行）</h4>
      <table class="wb-pp__table">
        <thead><tr><th>节点名称</th><th>比例 %</th><th>条件说明</th><th>金额（元）</th><th></th></tr></thead>
        <tbody>
          <tr v-for="(n, i) in f.paymentNodes" :key="i">
            <td><input v-model="n.name" type="text" placeholder="预付款 / 进度款 / 质保金"></td>
            <td><input type="text" inputmode="decimal" :value="pct(n.pctBp)" @change="onNodePct(i, $event)"></td>
            <td><input v-model="n.cond" type="text"></td>
            <td><input type="text" inputmode="decimal" :value="y(n.manual ? n.amountCents : d.nodes[i].auto)" @change="onNodeAmt(i, $event)"></td>
            <td><button type="button" class="wb-btn" @click="removeNode(i)">删除</button></td>
          </tr>
          <tr v-if="!f.paymentNodes.length"><td colspan="5" class="wb-pp__empty">还没有付款节点</td></tr>
        </tbody>
      </table>
      <div class="wb-pp__row">
        <button type="button" class="wb-btn" @click="addNode">添加节点</button>
        <span class="wb-pp__hint" :data-tone="d.nodesPct !== 10000 ? 'warn' : null">比例合计 {{ (d.nodesPct / 100).toFixed(2) }}% · 金额合计 {{ yuan(d.nodesAmt) }}<template v-if="d.nodesDiff">（与合同总金额差 {{ yuan(d.nodesDiff) }}）</template></span>
      </div>
      <h4>合同付款比例</h4>
      <div class="wb-pp__grid">
        <label><span>进度款支付比例 %</span><input type="text" inputmode="decimal" :value="pct(f.progressPayBp)" @change="onBp('progressPayBp', $event)"></label>
        <label><span>预付款扣回方式</span><select v-model="f.prepayRecover"><option value="none">不扣回</option><option value="ratio">按进度款比例扣回</option><option value="once">一次性扣回</option></select></label>
        <label><span>扣回说明</span><input v-model="f.prepayRecoverNote" type="text"></label>
        <label><span>质保金比例 %</span><input type="text" inputmode="decimal" :value="pct(f.retentionBp)" @change="onBp('retentionBp', $event)"></label>
        <label><span>质保金金额（元）</span><input type="text" inputmode="decimal" :value="y(d.retention)" @change="onManualMoney('retentionCents', $event)"></label>
        <label><span>缺陷责任期（月）</span><input v-model.number="f.defectMonths" type="number" min="0"></label>
        <label><span>质保金释放条件</span><input v-model="f.retentionRelease" type="text"></label>
      </div>
    </section>

    <section class="wb-pp__card">
      <h4>保证金</h4>
      <div class="wb-pp__grid">
        <label><span>农民工工资保证金比例 %</span><input type="text" inputmode="decimal" :value="pct(f.migrantBp)" @change="onBp('migrantBp', $event)"></label>
        <label><span>农民工工资保证金金额（元）</span><input type="text" inputmode="decimal" :value="y(d.migrant)" @change="onManualMoney('migrantCents', $event)"></label>
        <label><span>缴纳方式</span><select v-model="f.migrantMode"><option value="cash">现金</option><option value="bond">银行保函</option><option value="exempt">免缴</option></select></label>
        <label><span>返还条件 / 期限</span><input v-model="f.migrantNote" type="text" placeholder="手填"></label>
        <label><span>履约保证金 / 保函比例 %（选填）</span><input type="text" inputmode="decimal" :value="pct(f.perfBp)" @change="onBp('perfBp', $event)"></label>
        <label><span>履约保证金 / 保函金额（元）</span><input type="text" inputmode="decimal" :value="y(d.perf)" @change="onManualMoney('perfCents', $event)"></label>
        <label><span>履约保证金形式</span><select v-model="f.perfForm"><option value="cash">现金</option><option value="bond">保函</option></select></label>
        <label><span>退还节点</span><input v-model="f.perfRefundNote" type="text"></label>
      </div>
    </section>

    <section class="wb-pp__card">
      <h4>其他</h4>
      <div class="wb-pp__grid">
        <label><span>目标成本（选填，不含税，元）</span><input type="text" inputmode="decimal" :value="f.targetCostCents == null ? '' : y(f.targetCostCents)" @change="onMoney('targetCostCents', $event)"></label>
        <label><span>备注</span><input v-model="f.note" type="text"></label>
      </div>
    </section>

    <section class="wb-pp__card">
      <h4>历史版本（{{ history.length }}）</h4>
      <table class="wb-pp__table">
        <thead><tr><th>版本</th><th>时间</th><th>修改人</th><th>改动字段</th><th></th></tr></thead>
        <tbody>
          <tr v-for="it in history" :key="it.version">
            <td>第 {{ it.version }} 版</td>
            <td>{{ it.changedAt }}</td>
            <td>{{ it.changedBy || '本机' }}</td>
            <td :title="(it.changedFields || []).join('、')">{{ changedFieldsText(it) }}</td>
            <td>
              <template v-if="confirmRestore === it.version">
                <button type="button" class="wb-btn" data-variant="primary" :disabled="ro" @click="doRestore(it.version)">确认恢复</button>
                <button type="button" class="wb-btn" @click="confirmRestore = null">取消</button>
              </template>
              <button v-else type="button" class="wb-btn" :disabled="ro || it.version === meta.version" :title="ro ? hint : (it.version === meta.version ? '当前就是这一版' : null)" @click="confirmRestore = it.version">以此版恢复</button>
            </td>
          </tr>
          <tr v-if="!history.length"><td colspan="5" class="wb-pp__empty">还没有历史版本</td></tr>
        </tbody>
      </table>
    </section>
  </div>`,
};
