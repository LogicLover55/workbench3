// 新建账套向导（2026-12-20 阶段 7）—— 三步：输关键词 → 三源候选（易税项目 / NCC 账簿 / OA 单据）→ 确认保存
// 入口：设置 →「账簿」页签的「新建账套」按钮；左侧项目下拉旁的「＋ 新建账套」
// 候选取不到（离线/接口不可用）时对应列标黄并可重试，所有字段都可手工填写兜底。
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, writeInfo, toast, friendlyError, bumpReload } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';
import WriteButton from './WriteButton.js';
import FixHint from './FixHint.js';

const STATUS_TEXT = { ok: '实时', cache: '本地缓存', fallback: '本地快照', missing: '未取到', error: '未取到' };
const YEAR_NOW = new Date().getFullYear();

export default {
  name: 'BookWizard',
  components: { WriteButton, FixHint },
  props: { open: { type: Boolean, default: false } },
  emits: ['close', 'saved'],
  setup(props, { emit }) {
    const step = ref(1);
    const keyword = ref('');
    const loading = ref(false);
    const discovering = ref(false);
    const err = ref('');
    const errCode = ref('');
    const res = ref(null);
    const kwInput = ref('');
    const checks = ref(null);
    const preview = ref(null);
    const saving = ref(false);
    const saved = ref(null);
    // 2026-12-21：第二步候选列表限高 + OA 默认只展示 5 条，避免长列表把底部操作按钮顶出视野
    const oaExpanded = ref(false);
    const oaShown = computed(() => {
      const items = (src.value && src.value.oa && src.value.oa.items) || [];
      return oaExpanded.value ? items : items.slice(0, 5);
    });
    const selSummary = computed(() => {
      const ys = draft.yishui.proId ? `易税项目 ${draft.yishui.proId}` : '易税项目未选';
      const nc = draft.pk ? 'NCC 账簿已选' : 'NCC 账簿未选';
      return `${ys} · ${nc} · 关键词 ${draft.keywords.length} 个`;
    });

    const draft = reactive({
      key: '', label: '', abbr: '', project: '', pk: '', periodFrom: '', note: '',
      fiscalYears: String(YEAR_NOW), keywords: [], exclude: '',
      ncc: { name: '', orgPk: '', orgPkV: '', voucherTypePk: '' },
      yishui: { proId: '', proName: '', proCode: '', deptId: '', deptName: '', company: '' },
    });

    const ro = computed(() => writeInfo.value.readOnly);
    const hint = computed(() => writeInfo.value.hint || '');
    const src = computed(() => (res.value && res.value.sources) || null);

    function reset() {
      step.value = 1; keyword.value = ''; res.value = null; checks.value = null; preview.value = null; saved.value = null; oaExpanded.value = false;
      err.value = ''; errCode.value = '';
      Object.assign(draft, {
        key: '', label: '', abbr: '', project: '', pk: '', periodFrom: '', note: '',
        fiscalYears: String(YEAR_NOW), keywords: [], exclude: '',
        ncc: { name: '', orgPk: '', orgPkV: '', voucherTypePk: '' },
        yishui: { proId: '', proName: '', proCode: '', deptId: '', deptName: '', company: '' },
      });
    }
    watch(() => props.open, (v) => { if (v) reset(); });

    function fail(e) {
      err.value = friendlyError(e) || '操作失败';
      errCode.value = (e && e.code) || '';
    }
    function addKw(w) {
      const v = String(w || '').trim();
      if (!v) return;
      if (!draft.keywords.includes(v)) draft.keywords.push(v);
    }
    function removeKw(w) { draft.keywords = draft.keywords.filter(x => x !== w); }
    function pushKwInput() { if (kwInput.value) { addKw(kwInput.value); kwInput.value = ''; } }

    async function runDiscover() {
      const kw = keyword.value.trim();
      if (!kw) { err.value = '请先输入关键词'; return; }
      discovering.value = true; err.value = ''; errCode.value = '';
      try {
        res.value = await api.settings.booksDiscover({ keyword: kw });
        checks.value = null; preview.value = null; oaExpanded.value = false;
        if (res.value && res.value.keywords) res.value.keywords.forEach(addKw);
        step.value = 2;
      } catch (e) { fail(e); }
      finally { discovering.value = false; }
    }

    function pickYishui(it) {
      if (it.usedBy) return;
      draft.yishui.proId = it.proId || '';
      draft.yishui.proName = it.proName || '';
      draft.yishui.proCode = it.proCode || '';
      draft.yishui.deptId = it.deptId || '';
      draft.yishui.deptName = it.deptName || '';
      draft.yishui.company = it.company || '';
      if (!draft.project) draft.project = it.proName || '';
      checks.value = null; preview.value = null;
    }
    function pickNcc(it) {
      if (it.usedBy) return;
      draft.ncc.name = it.name || '';
      draft.pk = it.pk || '';
      draft.ncc.orgPk = it.orgPk || '';
      draft.ncc.orgPkV = it.orgPkV || '';
      draft.ncc.voucherTypePk = it.voucherTypePk || '';
      if (!draft.project) draft.project = it.name || '';
      checks.value = null; preview.value = null;
    }
    function addOaKw(it) {
      const t = String(it.title || '').trim();
      if (t) addKw(t.slice(0, 12));
    }

    function payload() {
      const years = String(draft.fiscalYears || '').split(/[、,，\s]+/).map(x => Number(x)).filter(Number.isInteger);
      const ex = String(draft.exclude || '').split(/[、,，\n]+/).map(x => x.trim()).filter(Boolean);
      return {
        key: draft.key, label: draft.label, abbr: draft.abbr, project: draft.project, pk: draft.pk,
        periodFrom: draft.periodFrom || null, note: draft.note,
        fiscalYears: years, keywords: draft.keywords.slice(), exclude: ex,
        ncc: { ...draft.ncc }, yishui: { ...draft.yishui },
      };
    }

    async function doVerify() {
      loading.value = true; err.value = ''; errCode.value = '';
      try {
        checks.value = await api.settings.booksVerify({ draft: payload() });
        preview.value = null;
      } catch (e) { fail(e); }
      finally { loading.value = false; }
    }
    async function doPreview() {
      loading.value = true; err.value = ''; errCode.value = '';
      try {
        preview.value = await api.settings.booksSave({ draft: payload() });
      } catch (e) { fail(e); }
      finally { loading.value = false; }
    }
    async function doSave() {
      if (!shouldSendWrite(writeInfo.value)) { toast(writeInfo.value.hint || '写操作暂不可用', 'warn'); return; }
      saving.value = true; err.value = ''; errCode.value = '';
      try {
        saved.value = await api.settings.booksSave({ draft: payload(), apply: true, operator: 'web' });
        toast(`账套「${saved.value.label || saved.value.key}」已保存，配置已生效`, 'ok');
        await refreshProjects();
        bumpReload();
      } catch (e) { fail(e); }
      finally { saving.value = false; }
    }
    async function refreshProjects() {
      try {
        const p = await api.meta.projects();
        if (p && Array.isArray(p.items)) app.projects = p.items;
      } catch (e) { /* 项目列表刷新失败不影响已保存结论 */ }
    }
    function finish() {
      const k = saved.value && saved.value.key;
      emit('saved', saved.value || null);
      if (k) emit('created', k);
      emit('close');
    }
    function close() { emit('close'); }
    // 2026-12-21：向导可随时关闭（右上角 × / Esc / 点遮罩），不必走完上一步下一步
    function onKey(e) { if (props.open && e.key === 'Escape') { e.preventDefault(); close(); } }
    onMounted(() => window.addEventListener('keydown', onKey));
    onBeforeUnmount(() => window.removeEventListener('keydown', onKey));

    return {
      step, keyword, loading, discovering, err, errCode, res, src, kwInput, checks, preview, saving, saved,
      oaExpanded, oaShown, selSummary,
      draft, ro, hint, STATUS_TEXT,
      runDiscover, pickYishui, pickNcc, addOaKw, addKw, removeKw, pushKwInput,
      doVerify, doPreview, doSave, finish, close, reset,
    };
  },
  template: `<div v-if="open" class="wb-bw__mask" role="dialog" aria-modal="true" aria-label="新建账套" @click.self="close">
    <div class="wb-bw__card" data-book-wizard>
      <header class="wb-bw__head">
        <h3 class="wb-bw__title">新建账套</h3>
        <span class="wb-bw__step">{{ step === 1 ? '第一步：输入关键词' : (step === 2 ? '第二步：从候选里选' : '第三步：核对并保存') }}</span>
        <button type="button" class="wb-bw__close" aria-label="关闭新建账套" title="关闭" @click="close">×</button>
      </header>
      <div class="wb-bw__body">
        <p v-if="err" class="wb-bw__err">{{ err }}</p>
        <FixHint v-if="err && errCode" :code="errCode" />

        <!-- 第一步：关键词 -->
        <section v-if="step === 1" class="wb-bw__sec">
          <p class="wb-bw__lead">输入项目关键词，从易税项目、NCC 账簿、OA 单据里找候选。</p>
          <div class="wb-bw__row">
            <label class="wb-bw__field wb-bw__field--wide">关键词
              <input type="text" v-model="keyword" placeholder="例如：示例客户B、示例客户B铝业" @keyup.enter="runDiscover">
            </label>
          </div>
        </section>

        <!-- 第二步：候选 -->
        <section v-if="step === 2 && src" class="wb-bw__sec">
          <div class="wb-bw__kws">
            <span class="wb-bw__kwlabel">建议关键词：</span>
            <span v-for="w in (res.keywords || [])" :key="w" class="wb-bw__chip" :data-on="draft.keywords.includes(w) ? '1' : null" @click="draft.keywords.includes(w) ? removeKw(w) : addKw(w)">{{ w }}</span>
          </div>
          <p v-if="res.keywordTakenBy && res.keywordTakenBy.length" class="wb-bw__warn">关键词已被这些账套使用：{{ res.keywordTakenBy.join('、') }}，建议换一个更精确的关键词。</p>

          <p class="wb-bw__lead">在下面三列里各点一个「选这个」（没有合适的可以跳过，下一步手工填写）；选好后点右下角「下一步：填写账套信息」。</p>
          <div class="wb-bw__cols">
            <div class="wb-bw__col" data-src="yishui">
              <h4 class="wb-bw__ct">易税项目<small>{{ src.yishui.count }} 条</small><span class="wb-bw__st" :data-st="src.yishui.status">{{ STATUS_TEXT[src.yishui.status] || src.yishui.status }}</span></h4>
              <p v-if="src.yishui.error" class="wb-bw__warn">{{ src.yishui.error }} <button type="button" class="wb-bw__link" @click="runDiscover">重试</button></p>
              <ul class="wb-bw__list">
                <li v-for="it in src.yishui.items" :key="it.proId" class="wb-bw__item" :data-picked="draft.yishui.proId === it.proId ? '1' : null" :data-used="it.usedBy ? '1' : null">
                  <div class="wb-bw__nm">{{ it.proName }}</div>
                  <div class="wb-bw__meta">易税项目 ID {{ it.proId }} · {{ it.company || '公司未标注' }}<template v-if="it.usedBy"> · 已被「{{ it.usedBy }}」占用</template></div>
                  <button type="button" class="wb-btn" :disabled="!!it.usedBy" @click="pickYishui(it)">{{ draft.yishui.proId === it.proId ? '已选' : '选这个' }}</button>
                </li>
                <li v-if="!src.yishui.items.length" class="wb-bw__empty">没有匹配的易税项目，可下一步手工填写</li>
              </ul>
            </div>

            <div class="wb-bw__col" data-src="ncc">
              <h4 class="wb-bw__ct">NCC 账簿<small>{{ src.ncc.count }} 条</small><span class="wb-bw__st" :data-st="src.ncc.status">{{ STATUS_TEXT[src.ncc.status] || src.ncc.status }}</span></h4>
              <p v-if="src.ncc.error" class="wb-bw__warn">{{ src.ncc.error }}（可先手工填写，联网刷新缓存后再核对）</p>
              <ul class="wb-bw__list">
                <li v-for="it in src.ncc.items" :key="it.pk" class="wb-bw__item" :data-picked="draft.pk === it.pk ? '1' : null" :data-used="it.usedBy ? '1' : null">
                  <div class="wb-bw__nm">{{ it.name }}</div>
                  <div class="wb-bw__meta">主键 {{ it.pk }}<template v-if="it.usedBy"> · 已被「{{ it.usedBy }}」占用</template></div>
                  <button type="button" class="wb-btn" :disabled="!!it.usedBy" @click="pickNcc(it)">{{ draft.pk === it.pk ? '已选' : '选这个' }}</button>
                </li>
                <li v-if="!src.ncc.items.length" class="wb-bw__empty">没有匹配的 NCC 账簿，可下一步手工填写</li>
              </ul>
            </div>

            <div class="wb-bw__col" data-src="oa">
              <h4 class="wb-bw__ct">OA 单据<small>{{ src.oa.count }} 条样本</small><span class="wb-bw__st" :data-st="src.oa.status">{{ STATUS_TEXT[src.oa.status] || src.oa.status }}</span></h4>
              <p v-if="src.oa.error" class="wb-bw__warn">{{ src.oa.error }}</p>
              <ul class="wb-bw__list">
                <li v-for="it in oaShown" :key="it.id" class="wb-bw__item">
                  <div class="wb-bw__nm" :title="it.title">{{ it.title }}</div>
                  <div class="wb-bw__meta">{{ it.businessDate || '日期未记录' }}<template v-if="it.project"> · {{ it.project }}</template></div>
                  <button type="button" class="wb-btn" @click="addOaKw(it)">取标题当关键词</button>
                </li>
                <li v-if="!src.oa.items.length" class="wb-bw__empty">近一年 OA 单据里没有命中标题</li>
              </ul>
              <button v-if="src.oa.items.length > 5" type="button" class="wb-bw__link wb-bw__more" @click="oaExpanded = !oaExpanded">{{ oaExpanded ? '收起，只看前 5 条 ▴' : '展开全部 ' + src.oa.items.length + ' 条 ▾' }}</button>
            </div>
          </div>

        </section>

        <!-- 第三步：确认 -->
        <section v-if="step === 3" class="wb-bw__sec">
          <div v-if="!saved" class="wb-bw__grid">
            <label class="wb-bw__field">账套编码（小写字母开头，只用小写字母、数字、下划线）
              <input type="text" v-model="draft.key" placeholder="小写字母编码">
            </label>
            <label class="wb-bw__field">简称
              <input type="text" v-model="draft.label" placeholder="简称">
            </label>
            <label class="wb-bw__field">项目全称
              <input type="text" v-model="draft.project" placeholder="示例客户B铝业项目">
            </label>
            <label class="wb-bw__field">简称字母（用于凭证摘要前缀，可留空）
              <input type="text" v-model="draft.abbr" placeholder="可留空">
            </label>
            <label class="wb-bw__field">年度（多个用顿号分隔）
              <input type="text" v-model="draft.fiscalYears" placeholder="例如 2026">
            </label>
            <label class="wb-bw__field">起始期间（可留空，格式 2026-07）
              <input type="text" v-model="draft.periodFrom" placeholder="例如 2026-07">
            </label>
            <label class="wb-bw__field wb-bw__field--wide">项目关键词（OA 单据按关键词归属本项目，至少一个）
              <span class="wb-bw__kwedit">
                <input type="text" v-model="kwInput" placeholder="输入后按回车或点添加" @keyup.enter="pushKwInput">
                <button type="button" class="wb-btn" @click="pushKwInput">添加</button>
              </span>
              <span class="wb-bw__kws">
                <span v-for="w in draft.keywords" :key="w" class="wb-bw__chip" data-on="1" title="点一下移除" @click="removeKw(w)">{{ w }} ×</span>
              </span>
            </label>
            <label class="wb-bw__field wb-bw__field--wide">排除词（多个用顿号分隔，避免把同名别的项目归进来）
              <input type="text" v-model="draft.exclude" placeholder="多个用顿号分隔">
            </label>
            <label class="wb-bw__field wb-bw__field--wide">备注
              <input type="text" v-model="draft.note" placeholder="可留空">
            </label>

            <h4 class="wb-bw__sub">易税项目</h4>
            <label class="wb-bw__field">易税项目 ID
              <input type="text" v-model="draft.yishui.proId" placeholder="数字编号">
            </label>
            <label class="wb-bw__field">易税项目名称
              <input type="text" v-model="draft.yishui.proName" placeholder="【示例建工】示例客户B铝业项目">
            </label>
            <label class="wb-bw__field">易税部门 ID
              <input type="text" v-model="draft.yishui.deptId" placeholder="数字编号">
            </label>

            <h4 class="wb-bw__sub">NCC 账簿</h4>
            <label class="wb-bw__field wb-bw__field--wide">NCC 账簿名称
              <input type="text" v-model="draft.ncc.name" placeholder="【示例建工】示例客户B铝业项目-基准账簿">
            </label>
            <label class="wb-bw__field">NCC 账簿主键
              <input type="text" v-model="draft.pk" placeholder="NCC 账簿主键">
            </label>
            <label class="wb-bw__field">业务单元主键
              <input type="text" v-model="draft.ncc.orgPk" placeholder="业务单元主键">
            </label>
            <label class="wb-bw__field">业务单元版本主键
              <input type="text" v-model="draft.ncc.orgPkV" placeholder="可留空">
            </label>
            <label class="wb-bw__field">凭证类别主键
              <input type="text" v-model="draft.ncc.voucherTypePk" placeholder="可留空或按实测填">
            </label>
          </div>

          <div v-if="checks && !saved" class="wb-bw__checks">
            <h4 class="wb-bw__sub">校验结果：{{ checks.ok ? '通过，可以预览并保存' : '有必填项未通过' }}</h4>
            <ul class="wb-bw__list">
              <li v-for="(c, i) in checks.checks" :key="i" class="wb-bw__chk" :data-level="c.ok ? 'ok' : c.level">{{ c.ok ? '✓' : (c.level === 'error' ? '✗' : '!') }} {{ c.label }}：{{ c.message }}</li>
            </ul>
          </div>

          <div v-if="preview && !saved" class="wb-bw__preview">
            <h4 class="wb-bw__sub">将要写入的文件</h4>
            <ul class="wb-bw__list">
              <li v-for="(f, i) in preview.files" :key="i" class="wb-bw__chk">{{ f.file }}：{{ f.action }}</li>
            </ul>
            <p class="wb-bw__note">写入前自动备份，校验不通过会回滚。</p>
          </div>

          <div v-if="saved" class="wb-bw__done">
            <h4 class="wb-bw__sub">账套「{{ saved.label }}」已保存</h4>
            <ul class="wb-bw__list">
              <li v-for="(s, i) in (saved.nextSteps || [])" :key="i" class="wb-bw__chk">{{ i + 1 }}. {{ s }}</li>
            </ul>
          </div>
        </section>
      </div>
      <footer class="wb-bw__foot">
        <template v-if="step === 1">
          <span class="wb-bw__sel">输入关键词后点「开始发现」</span>
          <button type="button" class="wb-btn" @click="close">取消</button>
          <button type="button" class="wb-btn" data-variant="primary" :disabled="discovering" @click="runDiscover">{{ discovering ? '查找中…' : '开始发现' }}</button>
        </template>
        <template v-else-if="step === 2 && src">
          <span class="wb-bw__sel">{{ selSummary }}</span>
          <button type="button" class="wb-btn" @click="step = 1">上一步</button>
          <button type="button" class="wb-btn" data-variant="primary" @click="step = 3">下一步：填写账套信息</button>
        </template>
        <template v-else-if="step === 3 && !saved">
          <span class="wb-bw__sel">{{ selSummary }}</span>
          <button type="button" class="wb-btn" @click="step = 2">上一步</button>
          <button type="button" class="wb-btn" :disabled="loading" @click="doVerify">{{ loading ? '校验中…' : '校验草稿' }}</button>
          <button type="button" class="wb-btn" :disabled="loading" @click="doPreview">{{ loading ? '生成中…' : '预览写入计划' }}</button>
          <WriteButton label="确认写入配置" primary :busy="saving" :previewable="false" @click="doSave" />
        </template>
        <template v-else-if="step === 3 && saved">
          <span class="wb-bw__sel">账套已保存</span>
          <button type="button" class="wb-btn" data-variant="primary" @click="finish">完成</button>
        </template>
      </footer>
    </div>
  </div>`,
};
