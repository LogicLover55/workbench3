// 凭证草稿编辑器（2026-12-08 按 2.1 版式重做：一屏看全，不再"编辑模式"分两步）
//   用户要求：① 信息密度提到 2.1 水平，一页显示完整 ② 摘要单行（不再换行）③ 科目选择器要能点开
//   ④ 人员/客商/现金流按列可编辑 ⑤ 按钮按 2.1 排：保存并校验 / 重新生成 / 确认写入 NCC / 绑定 / 作废
//   边界：写入 NCC 仍走凭证页的网关 + 确认框（这里只派事件，不新增写路径）；本地写仍只有
//        PUT /api/vouchers/drafts/:id（保存）、/cancel（作废）、/bind（绑定）。
import { ref, computed, watch, onMounted, onBeforeUnmount } from '../vue.js';
import { app, writeInfo, toast, friendlyError } from '../stores/app.js';
import { api, saveDraft, cancelDraft, bindDraft, regenerateDraft, auxFillDraft, switchDraft } from '../api/endpoints.js';
import Money from './Money.js';
import AuxPick from './AuxPick.js';

const yuanOf = c => (Number(c || 0) / 100).toFixed(2);
const centsOf = v => {
  const n = Number(String(v == null ? '' : v).replace(/[,，\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const AUX_KINDS = ['person', 'counterparty', 'team', 'project'];
const AUX_LABEL = { person: '人员', counterparty: '客商', team: '班组', project: '项目' };
const CF_OPTS = [['', '无'], ['QAW', '购商品/劳务'], ['QAX', '支付给职工'], ['QAY', '支付的税费'], ['QAS', '销售商品/提供劳务收到']];
/** 科目名是 NCC 全路径「管理费用\业务招待费」，拆成末级名 + 父级路径（2.1 同一口径） */
function splitName(name) {
  const segs = String(name || '').split(/[\\/]/).filter(Boolean);
  if (!segs.length) return { short: '', parent: '' };
  return { short: segs[segs.length - 1], parent: segs.slice(0, -1).join('\\') };
}

/**
 * 现查结果按草稿 id 存在组件外（2026-12-11）。
 * 原因：保存后父层会重取草稿（DraftModal 先置 loading、详情抽屉走 openRow），组件被销毁重建，
 * 放在 setup 里的候选列表会立刻消失 —— 用户刚看到候选就没了。
 */
const AUX_FIX = new Map();   // draftId -> 最近一次现查结果 {results:[...]}

export default {
  name: 'VoucherEditor',
  components: { Money, AuxPick },
  props: {
    draft: { type: Object, default: null },
    onSaved: { type: Function, default: null },
  },
  setup(props) {
    const uid = 'wbaux' + Math.random().toString(36).slice(2, 7);
    const busy = ref(false);
    const err = ref('');
    const msg = ref('');
    const lines = ref([]);
    const summary = ref('');
    const voucherDate = ref('');
    const attachment = ref(1);
    const subjects = ref([]);
    const subjAux = ref({});            // code → ['counterparty','team',...]（NCC 配的必挂辅助）
    const auxOpts = ref({ person: [], counterparty: [], team: [], project: [] });
    const subjFor = ref(-1);            // ≥0 = 右侧科目面板正在给这一行选科目
    const kw = ref('');
    const pkInput = ref('');
    const bindOpen = ref(false);
    const validation = ref(null);
    const regenPreview = ref(null);
    // 2026-12-11：辅助档案现查结果（照 2.1「保存时现查 + 近似候选人工认领」）
    //   auxFix.results[] = {kind,label,name,ok,source,pk,error:{code,message,advice,candidates}}
    const auxFix = ref(null);
    const auxBusy = ref(false);
    const ui = computed(() => (app.labels && app.labels.ui) || {});
    const ro = computed(() => writeInfo.value.readOnly);
    const d = computed(() => props.draft || {});
    const canEdit = computed(() => ['draft', 'exported'].includes(String(d.value.status || '')));
    const locked = computed(() => ro.value || !canEdit.value);
    /** 2026-12-10：已写入 NCC（status=entered 且未在 NCC 删除）时，「确认写入 NCC」直接置灰，
     *  避免重复写入（后端虽有拦截，但按钮看着可点就会误点）。vanished 后可重写，故排除。 */
    const written = computed(() => {
      const x = d.value;
      if (x.nccVanishedAt || x.ncc_vanished_at) return false;
      return String(x.status || '') === 'entered';
    });
    const book = computed(() => d.value.book || app.book || 'proj_a');

    function reset() {
      const x = d.value;
      summary.value = x.summary || '';
      voucherDate.value = String(x.voucherDate || x.voucher_date || '').slice(0, 10);
      attachment.value = x.attachment != null ? Number(x.attachment) : (x.docs ? x.docs.length : 1);
      lines.value = (x.lines || []).map(l => ({
        summary: l.summary || '',
        subjectCode: l.subjectCode || '',
        subjectName: l.subjectName || l.subjectPath || '',
        side: l.side === 'credit' ? 'credit' : 'debit',
        amountCents: Math.abs(Number(l.amountCents != null ? l.amountCents : (l.side === 'credit' ? l.creditCents : l.debitCents)) || 0),
        aux: (l.aux && typeof l.aux === 'object') ? { ...l.aux } : {},
        cf: l.cf || (l.aux && l.aux.cashFlow) || '',
        // 保存时必须原样回传，否则手改一次就丢掉「这行属于哪张单、哪张票」——抵扣额勾稽会直接失效
        oaId: l.oaId || null, invoiceIds: l.invoiceIds || [], kind: l.kind || null,
        cfAmountCents: l.cfAmountCents == null ? null : Number(l.cfAmountCents),
      }));
      err.value = ''; msg.value = ''; validation.value = x.validation || null;
      amtEdit.value = {};
      // 现查结果跟着草稿 id 走：同一张草稿重载（保存后父层刷新）时保留候选，
      // 校验里辅助核算已经通过就把它清掉（候选已解决，留着会误导）。
      const id = x.id != null ? x.id : null;
      const auxPass = ((x.validation && x.validation.checks) || []).some(c => c.code === 'aux_missing' && (c.pass || c.skipped));
      if (id != null && auxPass) AUX_FIX.delete(id);
      auxFix.value = id != null ? (AUX_FIX.get(id) || null) : null;
      subjFor.value = -1;
    }
    watch(() => props.draft, reset);

    onMounted(async () => {
      reset();
      try {
        const r = await api.settings.subjects({ book: book.value });
        const items = (r && r.items) || [];
        subjects.value = items;
        const m = {};
        for (const s of items) if (s && s.auxRequired && s.auxRequired.length) m[String(s.code)] = s.auxRequired;
        subjAux.value = m;
        fillProjectAll();   // 科目辅助配置就绪后，补该挂项目却空着的行
      } catch (e) { /* 科目表取不到不阻断编辑，只是不能改科目 */ }
      // 辅助档案候选（本地 ncc_ref 缓存），只做输入提示，不强制
      for (const [k, kind] of [['person', 'person'], ['counterparty', 'customer'], ['team', 'team'], ['project', 'project']]) {
        try {
          let items2 = (r && r.items) || [];
          // 项目候选里本账簿那个排最前（ncc_ref 的 project 是集团级、不分账簿，两个项目都会列出来）
          if (k === 'project' && defaultProject.value) {
            const dp = defaultProject.value;
            items2 = [...items2].sort((a, b) => (String(b && b.name) === dp) - (String(a && a.name) === dp));
          }
          auxOpts.value = { ...auxOpts.value, [k]: items2 };
        } catch (e) { /* 提示缺失不影响手填 */ }
      }
    });

    const totals = computed(() => {
      let dr = 0, cr = 0;
      for (const l of lines.value) { if (l.side === 'debit') dr += Number(l.amountCents || 0); else cr += Number(l.amountCents || 0); }
      return { dr, cr, diff: dr - cr, blocked: dr !== cr };
    });
    const checks = computed(() => ((validation.value && validation.value.checks) || []));
    const blockers = computed(() => ((validation.value && validation.value.blockers) || []));
    /**
     * 2026-12-11（用户：填「示例客户H」保存时只报异常，没像 2.1 那样把含关键字的客商列出来选）
     * 3.0 保存只认本地 ncc_ref，未命中只给 warning。这里补上 2.1 的后半段：
     *   保存后发现「辅助核算本地缓存可查」未通过 → 现查 NCC（aux_lookup 三级兜底）
     *   → 精确同名即回写缓存；只有近似则把候选摆出来，点名字填进对应行（不自动采用）。
     */
    const auxLocalMiss = computed(() => {
      const c = ((validation.value && validation.value.checks) || []).find(x => x.code === 'aux_missing');
      return !!(c && !c.pass && !c.skipped);
    });
    /** 只有近似、没有精确同名 → 列候选给人认领（2.1 AUX_NO_EXACT 同口径） */
    const auxCands = computed(() => {
      const rs = (auxFix.value && auxFix.value.results) || [];
      return rs.filter(x => !x.ok && x.error && x.error.code === 'NCC_NO_EXACT' && (x.error.candidates || []).length);
    });
    /** 真查不到 / 会话过期 / 该类型不支持现查 → 只说原因，不给假候选 */
    const auxNotes = computed(() => {
      const rs = (auxFix.value && auxFix.value.results) || [];
      return rs.filter(x => !x.ok && !(x.error && x.error.code === 'NCC_NO_EXACT'))
        .map(x => `${x.label || ''}「${x.name}」：${(x.error && x.error.advice) || (x.error && x.error.message) || '现查未命中'}`);
    });
    /** 本次现查命中并已写入档案缓存的（下次保存/写入 NCC 直接命中） */
    const auxFilled = computed(() => ((auxFix.value && auxFix.value.results) || []).filter(x => x.ok));
    const auxErr = computed(() => (auxFix.value && auxFix.value.error) || '');
    // 2026-12-11：设置页停用的科目不再出现在候选里（用户要求：用不到的科目太多，容易误选）。
    //   停用只影响本面板；行上已有的科目码/名称照常显示，不改写、不阻断保存与写入 NCC。
    const offSubjects = computed(() => subjects.value.filter(s => s && s.disabled));
    const filtered = computed(() => {
      const k = kw.value.trim().toLowerCase();
      const all = subjects.value.filter(s => s && !s.disabled);
      if (!k) return all.slice(0, 80);
      return all.filter(s => String(s.code).toLowerCase().includes(k) || String(s.name || '').toLowerCase().includes(k)).slice(0, 80);
    });

    /** 该行必须挂哪些辅助：科目配置 + 行上已有的（已有的必须能看见、能改） */
    function needOf(l) {
      const req = new Set(subjAux.value[String(l.subjectCode || '')] || []);
      for (const k of AUX_KINDS) if (l.aux && l.aux[k]) req.add(k);
      return req;
    }
    const needTeam = l => needOf(l).has('team');
    const needProject = l => needOf(l).has('project');
    /**
     * 2026-12-11（用户）：凭证草稿里「项目」辅助核算，松岭账簿用松岭单据生成的草稿，
     * 默认就应该是松岭项目（一账簿一项目）。
     * 后端生成草稿时其实已经自动补了（auxDef.fill），但只补「生成那一刻」；
     * 用户在编辑器里换科目 / 加一行之后，项目框是空的，只能手打档案全名 ——
     * 这里按草稿的 defaultProject（后端 refs.projectNameOf(d.book)）即时补上，可再手改。
     */
    const defaultProject = computed(() => {
      const x = d.value && d.value.defaultProject;
      return x ? String(x).trim() : '';
    });
    function fillProject(i) {
      const l = lines.value[i]; if (!l) return;
      const dp = defaultProject.value;
      if (!dp) return;
      const req = subjAux.value[String(l.subjectCode || '')] || [];
      if (!req.includes('project')) return;
      if (String((l.aux || {}).project || '').trim()) return;
      l.aux = { ...(l.aux || {}), project: dp };
    }
    /** 进编辑器时把已生成草稿里「该挂项目却空着」的行补上（历史草稿/人工换过科目的） */
    function fillProjectAll() {
      lines.value.forEach((_, i) => fillProject(i));
    }
    /** 必挂但没填 → 顶栏提示（写 NCC 前必须补，别等到 NCC 报错） */
    const auxMissing = computed(() => {
      const out = [];
      lines.value.forEach((l, i) => {
        const req = subjAux.value[String(l.subjectCode || '')] || [];
        for (const k of req) {
          const v = String((l.aux || {})[k] || '').trim();
          if (!v) out.push(`第 ${i + 1} 行 ${l.subjectCode || ''} 缺${AUX_LABEL[k] || k}`);
        }
      });
      return out;
    });

    function shortName(l) { return splitName(l.subjectName).short || '—'; }
    function parentName(l) { return splitName(l.subjectName).parent; }
    function auxOf(l, k) { return (l.aux && l.aux[k]) || ''; }
    function setAux(i, k, v) {
      const l = lines.value[i];
      l.aux = { ...(l.aux || {}), [k]: v };
    }
    // 2026-12-15：金额输入框编辑期间显示原始输入串（不清回 toFixed(2)），否则敲「.」后
    //   值被规范成 12.00、光标被顶走，小数点乱跳/输不进去；失焦后统一回显两位小数
    const amtEdit = ref({});
    function amtShown(i, l) { const v = amtEdit.value[i]; return v != null ? v : yuanOf(l.amountCents); }
    function onAmountInput(i, v) {
      const l = lines.value[i]; if (!l) return;
      amtEdit.value = { ...amtEdit.value, [i]: v };
      l.amountCents = centsOf(v);
      l.cfAmountCents = null;   // 行金额变了，原部分分析额不再可信（保存时按净额重算）
    }
    /** 改借贷方向：原现金流方向可能不再合法，清掉后由保存时按净额重挂 */
    function onSideChange(i, v) {
      const l = lines.value[i]; if (!l) return;
      l.side = v === 'credit' ? 'credit' : 'debit';
      l.cf = ''; l.cfAmountCents = null;
    }
    /** 重算现金流：清空各行分析后走保存（后端按货币资金净额重新挂/补齐） */
    async function recalcCf() {
      if (locked.value) return;
      for (const l of lines.value) { l.cf = ''; l.cfAmountCents = null; }
      toast('已清空现金流分析，正在按货币资金净额重算…', 'info');
      await save();
    }
    /* 2026-12-27 人工切换口径（转账增减资金 / 材料结算↔冲借款 / 借款内行↔外埠 / 借款甲方代付）：
     *   按钮列表由后端 draftView 按草稿现状算好（d.switches），点一下调 switch 接口落库后刷新。 */
    const switches = computed(() => (d.value && d.value.switches) || []);
    const switchBusy = ref(false);
    const switchAsk = ref(null);
    const switchParty = ref('');
    const switchSuffix = ref('');
    async function runSwitch(kind, opts) {
      switchBusy.value = true; err.value = ''; msg.value = '';
      try {
        const r = await switchDraft(d.value.id, kind, opts || {});
        if (r && r.ok === false) {
          const b0 = (r.blockers || [])[0];
          err.value = (b0 && b0.message) || '切换失败';
          toast(err.value, 'warn');
          return;
        }
        msg.value = (r && r.messages && r.messages[0]) || '已切换';
        toast(msg.value, 'ok');
        switchAsk.value = null;
        if (props.onSaved) props.onSaved();
      } catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { switchBusy.value = false; }
    }
    function doSwitch(s) {
      if (locked.value || switchBusy.value) return;
      if (s && s.needInput) { switchAsk.value = s; switchParty.value = ''; switchSuffix.value = ''; return; }
      runSwitch(s.kind, {});
    }
    function confirmOwnerPay() {
      if (!switchAsk.value) return;
      const cp = String(switchParty.value || '').trim();
      const sf = String(switchSuffix.value || '').trim();
      if (!cp || !sf) { toast('请填写甲方单位全称与代付后缀', 'warn'); return; }
      runSwitch(switchAsk.value.kind, { counterparty: cp, suffix: sf });
    }
    function onAmountBlur(i) {
      if (!(i in amtEdit.value)) return;
      const next = { ...amtEdit.value }; delete next[i]; amtEdit.value = next;
    }
    function addLine() {
      amtEdit.value = {};
      lines.value = [...lines.value, { summary: summary.value, subjectCode: '', subjectName: '', side: 'debit', amountCents: 0, aux: {}, cf: '', oaId: null, invoiceIds: [], kind: null }];
    }
    function delLine(i) { amtEdit.value = {}; lines.value = lines.value.filter((_, j) => j !== i); }
    function dupLine(i) {
      amtEdit.value = {};
      const src = lines.value[i];
      const copy = { ...src, aux: { ...(src.aux || {}) }, invoiceIds: [...(src.invoiceIds || [])] };
      const next = [...lines.value]; next.splice(i + 1, 0, copy); lines.value = next;
    }
    /** 选科目：右侧面板就位（不浮在行上，避免遮住相邻行；也不依赖动态定位样式） */
    function openPicker(i) {
      if (locked.value) return;
      subjFor.value = subjFor.value === i ? -1 : i;
      kw.value = '';
    }
    function closePicker() { subjFor.value = -1; }
    function choose(s) {
      const i = subjFor.value; if (i < 0) return;
      const l = lines.value[i];
      const changed = String(l.subjectCode || '') !== String(s.code || '');
      l.subjectCode = s.code;
      l.subjectName = s.name || s.code;
      // 2026-12-27：换科目后原现金流项目可能不再适用（换成货币资金/非货币资金），清掉由保存时按净额重挂
      if (changed) { l.cf = ''; l.cfAmountCents = null; }
      subjFor.value = -1;
      fillProject(i);   // 换到需要项目辅助的科目 → 默认带本账簿项目
    }
    /** Esc 先关科目面板（捕获阶段拦下，别让外层把整个弹窗/抽屉关掉） */
    function onEsc(e) {
      if (e.key !== 'Escape' || subjFor.value < 0) return;
      e.stopPropagation(); e.preventDefault();
      subjFor.value = -1;
    }
    onMounted(() => document.addEventListener('keydown', onEsc, true));
    onBeforeUnmount(() => document.removeEventListener('keydown', onEsc, true));

    /**
     * 现查补档（只读期不发；POST /api/settings/aux-fill 要 body.trigger='ui' 才被后端接管）
     * 不传 names → 补这张草稿里所有本地缺的档案；传 names → 补指定档案（点候选后用）。
     */
    async function fillAux(names) {
      if (ro.value) return null;
      auxBusy.value = true;
      try {
        const r = await auxFillDraft(d.value.id, names && names.length ? { names } : {});
        auxFix.value = r;
        if (d.value.id != null) AUX_FIX.set(d.value.id, r);
        return r;
      } catch (e) {
        auxFix.value = { results: [], error: friendlyError(e) };
        toast('现查辅助档案失败：' + friendlyError(e), 'warn');
        return null;
      } finally { auxBusy.value = false; }
    }
    /** 点候选名：填进所有填着该关键字的行 → 落档案缓存 → 重存一次让校验项刷新 */
    async function pickCandidate(group, cand) {
      const kind = group.kind;
      const from = String(group.name || '');
      let n = 0;
      lines.value.forEach(l => {
        if (String((l.aux || {})[kind] || '').trim() === from) { l.aux = { ...(l.aux || {}), [kind]: cand.name }; n++; }
      });
      if (!n) { toast('没找到填着「' + from + '」的行，请手工改', 'warn'); return; }
      await fillAux([{ kind, name: cand.name }]);
      toast('已填入「' + cand.name + '」' + (n > 1 ? '（' + n + ' 行）' : '') + '，正在重新校验', 'ok');
      await save(true);
    }
    /** skipFill=true：本次保存后不再触发现查（候选点选后重存时用，避免反复打 NCC） */
    async function save(skipFill) {
      if (locked.value) return;
      busy.value = true; err.value = ''; msg.value = '';
      try {
        const body = {
          summary: summary.value,
          voucherDate: voucherDate.value || d.value.voucherDate || null,
          attachment: Number(attachment.value || 0),
          lines: lines.value.map(l => ({
            summary: l.summary, side: l.side, subjectCode: l.subjectCode, amountCents: Number(l.amountCents || 0),
            aux: l.aux || {}, cf: l.cf || null,
            oaId: l.oaId || null, invoiceIds: l.invoiceIds || [], kind: l.kind || null, cfAmountCents: l.cfAmountCents,
          })),
        };
        const r = await saveDraft(d.value.id, body);
        validation.value = (r && r.validation) || null;
        const blocked = (validation.value && validation.value.blockers || []).length;
        msg.value = blocked ? `已保存，但有 ${blocked} 项待处理（见下方校验）` : '已保存并校验通过';
        toast(msg.value, blocked ? 'warn' : 'ok');
        if (props.onSaved) props.onSaved();
        // 2026-12-11：本地缓存查不到辅助 → 照 2.1 现查 NCC，命中即缓存，只有近似则给候选
        if (skipFill !== true && !ro.value && auxLocalMiss.value) await fillAux();
      } catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { busy.value = false; }
    }
    async function doCancel() {
      if (locked.value) return;
      busy.value = true; err.value = '';
      try { await cancelDraft(d.value.id); toast('草稿已作废', 'ok'); if (props.onSaved) props.onSaved(); }
      catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { busy.value = false; }
    }
    /** 重新生成：先干跑把差异摆出来，用户点「确认覆盖」才落库（重算会丢弃手改） */
    async function doRegenerate() {
      if (locked.value) return;
      busy.value = true; err.value = ''; regenPreview.value = null;
      try { regenPreview.value = await regenerateDraft(d.value.id, false); }
      catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { busy.value = false; }
    }
    async function applyRegenerate() {
      if (locked.value || !regenPreview.value) return;
      busy.value = true; err.value = '';
      try {
        const r = await regenerateDraft(d.value.id, true);
        toast(`已按规则重算分录（${(r.after && r.after.lineCount) || 0} 行）`, r.ok === false ? 'warn' : 'ok');
        regenPreview.value = null;
        if (props.onSaved) props.onSaved();
      } catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { busy.value = false; }
    }
    async function doBind() {
      if (ro.value) return;
      if (!pkInput.value.trim()) { err.value = '请先填写 NCC 凭证的主键'; return; }
      busy.value = true; err.value = '';
      try {
        const r = await bindDraft(d.value.id, pkInput.value.trim());
        if (r && r.ok === false) { err.value = (r.blockers || []).join('；') || '绑定条件不满足'; toast(err.value, 'warn'); return; }
        toast('已绑定 NCC 凭证', 'ok'); pkInput.value = ''; bindOpen.value = false; if (props.onSaved) props.onSaved();
      } catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { busy.value = false; }
    }
    /** 写入 NCC：交给页面层的确认框 + 网关（本组件不直接发写请求） */
    function askWrite() {
      if (written.value) { toast('已写入 NCC，如需重写请先在 NCC 删除该凭证', 'warn'); return; }
      try {
        window.dispatchEvent(new CustomEvent('wb:write-draft', { detail: { id: d.value.id, draftNo: d.value.draftNo || d.value.draft_no || '' } }));
      } catch (e) { toast('打开确认框失败：' + friendlyError(e), 'danger'); }
    }

    return { d, ro, locked, written, busy, err, msg, lines, summary, voucherDate, attachment, totals, checks, blockers, filtered, kw,
      subjFor, pkInput, bindOpen, validation, ui, regenPreview, auxOpts, uid, CF_OPTS, auxMissing, offSubjects,
      auxFix, auxBusy, auxCands, auxNotes, auxFilled, auxErr, fillAux, pickCandidate,
      startEdit: () => {}, addLine, delLine, dupLine, openPicker, closePicker, choose, amtShown, onAmountInput, onAmountBlur, onSideChange, recalcCf, setAux, auxOf, fillProject,
      switches, switchBusy, switchAsk, switchParty, switchSuffix, doSwitch, confirmOwnerPay,
      shortName, parentName, needTeam, needProject, save, doCancel, doBind, doRegenerate, applyRegenerate, askWrite, yuanOf };
  },
  template: `<div class="wb-vd">
    <div class="wb-vd__meta">
      <label class="wb-vd__f"><span>制单日期</span><input type="date" :value="voucherDate" :disabled="locked" aria-label="制单日期" @input="voucherDate = $event.target.value"></label>
      <label class="wb-vd__f wb-vd__f--n"><span>附单据数</span><input type="number" min="0" :value="attachment" :disabled="locked" aria-label="附单据数" @input="attachment = $event.target.value"></label>
      <label class="wb-vd__f wb-vd__f--grow"><span>摘要</span><input :value="summary" :disabled="locked" aria-label="凭证摘要" @input="summary = $event.target.value"></label>
    </div>

    <p v-if="locked" class="wb-vd__hint">当前状态「{{ d.status }}」不可编辑。</p>
    <p v-if="auxMissing.length" class="wb-vd__tip">
      <b>辅助核算必挂未填：</b>{{ auxMissing.slice(0, 3).join('；') }}<template v-if="auxMissing.length > 3"> 等 {{ auxMissing.length }} 处</template>
    </p>

    <div class="wb-vd__body">
    <div class="wb-vd__scroll">
      <table class="wb-table wb-vd__table">
        <thead><tr>
          <th class="c-no">#</th>
          <th class="c-side">借/贷</th>
          <th class="c-code">科目</th>
          <th class="c-name">科目名称</th>
          <th class="c-sum">摘要</th>
          <th class="c-amt" data-align="right">金额</th>
          <th class="c-person">人员</th>
          <th class="c-cp">客商</th>
          <th class="c-cf">现金流</th>
          <th class="c-act">操作</th>
        </tr></thead>
        <tbody>
          <tr v-for="(l, i) in lines" :key="i" :data-sel="subjFor === i ? '1' : null">
            <td class="c-no">{{ i + 1 }}</td>
            <td class="c-side">
              <select :value="l.side" :disabled="locked" aria-label="借贷方向" @change="onSideChange(i, $event.target.value)">
                <option value="debit">借</option><option value="credit">贷</option>
              </select>
            </td>
            <td class="c-code">
              <button type="button" class="wb-vd__subj" :class="{ 'is-miss': !l.subjectCode }" :disabled="locked"
                :title="l.subjectName || '点这里选科目'" @click="openPicker(i)">{{ l.subjectCode || '选科目' }}</button>
            </td>
            <td class="c-name" :title="l.subjectName || ''">
              <div class="wb-vd__n">{{ shortName(l) }}</div>
              <div v-if="parentName(l)" class="wb-vd__p">{{ parentName(l) }}</div>
            </td>
            <td class="c-sum"><input :value="l.summary" :disabled="locked" aria-label="行摘要" @input="l.summary = $event.target.value"></td>
            <td class="c-amt" data-align="right"><input class="wb-vd__num" :value="amtShown(i, l)" :disabled="locked" inputmode="decimal" aria-label="行金额" @input="onAmountInput(i, $event.target.value)" @blur="onAmountBlur(i)"></td>
            <td class="c-person"><AuxPick :model-value="auxOf(l, 'person')" :opts="auxOpts.person" :disabled="locked"
                placeholder="人员" @update:model-value="setAux(i, 'person', $event)" /></td>
            <td class="c-cp">
              <AuxPick :model-value="auxOf(l, 'counterparty')" :opts="auxOpts.counterparty" :disabled="locked"
                placeholder="客商" @update:model-value="setAux(i, 'counterparty', $event)" />
              <AuxPick v-if="needTeam(l)" input-class="wb-vd__sub" :model-value="auxOf(l, 'team')" :opts="auxOpts.team"
                :disabled="locked" placeholder="班组（必挂）" @update:model-value="setAux(i, 'team', $event)" />
              <AuxPick v-if="needProject(l)" input-class="wb-vd__sub" :model-value="auxOf(l, 'project')" :opts="auxOpts.project"
                :disabled="locked" placeholder="项目（必挂）" @update:model-value="setAux(i, 'project', $event)" />
            </td>
            <td class="c-cf">
              <select :value="l.cf || ''" :disabled="locked" aria-label="现金流项目" @change="l.cf = $event.target.value">
                <option v-for="o in CF_OPTS" :key="o[0]" :value="o[0]">{{ o[1] }}</option>
              </select>
            </td>
            <td class="c-act">
              <button v-if="!locked" type="button" class="wb-vd__link" @click="dupLine(i)">复制</button>
              <button v-if="!locked" type="button" class="wb-vd__link" @click="delLine(i)">删</button>
            </td>
          </tr>
          <tr v-if="!lines.length"><td colspan="10" class="wb-table-empty">没有分录</td></tr>
        </tbody>
      </table>
    </div>

    <!-- 科目面板：点科目格子就地展开在右侧，选完即收，不遮住任何一行 -->
    <aside v-if="subjFor >= 0" class="wb-vd__panel">
      <div class="wb-vd__panelhead">
        <span>第 {{ subjFor + 1 }} 行选科目</span>
        <button type="button" class="wb-vd__link" @click="closePicker">关闭</button>
      </div>
      <input v-model="kw" class="wb-vd__kw" placeholder="编码或名称筛选，回车选第一条" aria-label="筛选科目"
        @keydown.esc.stop.prevent="closePicker()" @keydown.enter.prevent="filtered.length && choose(filtered[0])">
      <div class="wb-vd__plist">
        <button v-for="s in filtered" :key="s.code" type="button" class="wb-vd__pitem" @click="choose(s)">
          <span class="wb-vd__pcode">{{ s.code }}</span><span class="wb-vd__pname">{{ s.name }}</span>
        </button>
        <p v-if="!filtered.length" class="wb-vd__hint">没有匹配的科目</p>
      </div>
      <p class="wb-vd__offhint" v-if="offSubjects.length">
        已停用 {{ offSubjects.length }} 个科目（设置 → 科目 可恢复）
      </p>
    </aside>
    </div>

    <div class="wb-vd__totals">
      <span>借 <Money :cents="totals.dr" side="dr" /></span>
      <span>贷 <Money :cents="totals.cr" side="cr" /></span>
      <span class="wb-vd__diff" :data-tone="totals.blocked ? 'danger' : 'ok'">差额 {{ yuanOf(totals.diff) }}</span>
      <button v-if="!locked" type="button" class="wb-vd__link" @click="addLine">+ 加一行</button>
      <button v-if="!locked" type="button" class="wb-vd__link" @click="recalcCf"
        title="清空各行现金流分析，保存时按货币资金净额重新挂/补齐">重算现金流</button>
      <template v-if="!locked && switches.length">
        <button v-for="s in switches" :key="s.kind" type="button" class="wb-vd__link" :disabled="switchBusy || busy"
          :title="s.needInput ? '该账簿未预配代付客商/后缀，点后填写' : '按规则切换分录口径（人工判断，可再切回）'"
          @click="doSwitch(s)">{{ s.label }}</button>
      </template>
      <span class="wb-vd__checks">
        <span v-for="c in checks" :key="c.code" class="wb-vd__chk" :data-s="c.skipped ? 'skip' : (c.pass ? 'ok' : 'no')" :title="c.detail || ''">
          {{ c.skipped ? '·' : (c.pass ? '✓' : '✕') }} {{ c.label }}
        </span>
      </span>
    </div>

    <ul v-if="blockers.length" class="wb-vd__blockers"><li v-for="(b, i) in blockers" :key="i">{{ b.message || b.code }}</li></ul>

    <!-- 2026-12-11：辅助档案现查结果（照 2.1 的「无精确同名 → 列候选」口径，点名字填进对应行） -->
    <div v-if="auxCands.length || auxNotes.length || auxFilled.length || auxErr" class="wb-vd__aux">
      <div v-if="auxFilled.length" class="wb-vd__auxok">
        已从 NCC 查到并保存档案 {{ auxFilled.length }} 条（{{ auxFilled.map(x => (x.label || '') + '「' + x.name + '」').join('、') }}），重新保存即通过。
      </div>
      <template v-if="auxCands.length">
        <div class="wb-vd__auxhead">没有精确同名的档案，以下是现查到的近似档案（点名字填入）。</div>
        <div v-for="g in auxCands" :key="g.kind + '|' + g.name" class="wb-vd__auxrow">
          <span class="wb-vd__auxfrom">{{ g.label || '' }}「{{ g.name }}」</span>
          <button v-for="c in g.error.candidates" :key="c.pk || c.name" type="button" class="wb-vd__auxcand"
            :title="c.code || ''" :disabled="auxBusy || locked" @click="pickCandidate(g, c)">{{ c.name }}</button>
        </div>
      </template>
      <div v-for="(n, i) in auxNotes" :key="'n' + i" class="wb-vd__auxnote">{{ n }}</div>
      <div v-if="auxErr" class="wb-vd__auxnote">现查失败：{{ auxErr }}</div>
    </div>

    <p v-if="msg" class="wb-vd__hint">{{ msg }}</p>
    <p v-if="err" class="wb-dry__err">{{ err }}</p>

    <div v-if="switchAsk" class="wb-vd__regen">
      甲方代付：请填写甲方单位全称与代付后缀（该账簿未预配）
      <input class="wb-vd__pk" v-model="switchParty" placeholder="甲方单位全称" aria-label="甲方单位全称">
      <input class="wb-vd__pk" v-model="switchSuffix" placeholder="代付后缀（如 示例能源代付）" aria-label="代付后缀">
      <button type="button" class="wb-btn" :disabled="switchBusy" @click="confirmOwnerPay">确认切换</button>
      <button type="button" class="wb-btn" :disabled="switchBusy" @click="switchAsk = null">取消</button>
    </div>

    <p v-if="regenPreview" class="wb-vd__regen">
      重算结果：{{ regenPreview.before.lineCount || 0 }} 行 → {{ regenPreview.after.lineCount || 0 }} 行；
      借方 {{ yuanOf(regenPreview.before.debitCents) }} → {{ yuanOf(regenPreview.after.debitCents) }}，
      贷方 {{ yuanOf(regenPreview.before.creditCents) }} → {{ yuanOf(regenPreview.after.creditCents) }}。
      覆盖会丢弃所有手改。
      <button type="button" class="wb-btn" :disabled="busy" @click="applyRegenerate">确认覆盖</button>
      <button type="button" class="wb-btn" :disabled="busy" @click="regenPreview = null">取消</button>
    </p>

    <div class="wb-vd__acts">
      <button type="button" class="wb-btn" data-variant="primary" :disabled="locked || busy || auxBusy" @click="save()">保存并校验</button>
      <button type="button" class="wb-btn" :disabled="locked || busy || auxBusy" @click="doRegenerate">重新生成</button>
      <button type="button" class="wb-btn" :disabled="locked || busy || auxBusy" @click="fillAux()"
        title="从 NCC 查找档案（完全同名才保存）">查 NCC 档案</button>
      <button type="button" class="wb-btn" data-variant="danger" :disabled="locked || busy || written"
        :title="written ? '已写入 NCC，如需重写请先在 NCC 删除该凭证' : ''" @click="askWrite">确认写入 NCC</button>
      <button type="button" class="wb-btn" :disabled="busy" @click="bindOpen = !bindOpen">绑定 NCC 凭证</button>
      <template v-if="bindOpen">
        <input class="wb-vd__pk" v-model="pkInput" placeholder="NCC 凭证主键" aria-label="NCC 凭证主键">
        <button type="button" class="wb-btn" :disabled="ro || busy" @click="doBind">绑定</button>
      </template>
      <button type="button" class="wb-btn" :disabled="locked || busy" @click="doCancel">作废</button>
      <span class="wb-vd__note">{{ d.status === 'draft' ? '保存到本工作台草稿；写入 NCC 时再确认' : '' }}</span>
    </div>
  </div>`,
};
