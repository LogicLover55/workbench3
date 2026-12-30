// 设置·科目启用/禁用（2026-12-11，用户要求）
//   痛点：NCC 里 800+ 个科目，实际常用不到一成，凭证「选科目」面板全列出来容易点错。
//   做法：树形列出全部科目（按 code 前缀 4/6/8/10 位分层，与 NCC 科目树一致），
//     勾选框 = 启用；取消勾选 = 停用（含其全部下级）。保存后凭证面板不再列出停用科目。
//   边界：
//     · 只写 3.0 本地 v3_subject_disabled，不改 ncc_ref、不影响写入 NCC（已用该科目的草稿照常可写）；
//     · 保存是全量清单（前端看到什么就是库内结果），默认只作用于当前账簿；
//       「同步到全部账簿」勾上则四个账簿写同一份清单（科目 PK 不跨账簿，但科目码集合基本相同）。
import { ref, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, writeInfo, toast, friendlyError } from '../stores/app.js';
import { shouldSendWrite } from '../lib/guard.js';
import WriteButton from './WriteButton.js';

const AUX_LABEL = { person: '人员', counterparty: '客商', team: '班组', project: '项目' };
/** 科目全路径「管理费用\业务招待费」→ 末级名 */
const shortOf = name => { const segs = String(name || '').split(/[\\/]/).filter(Boolean); return segs.length ? segs[segs.length - 1] : ''; };
/** 4 位一级 → 6 位二级 → 8 位三级 → 10 位四级，每级 +2 位 */
const depthOf = code => Math.max(0, Math.round((String(code).length - 4) / 2));

export default {
  name: 'SubjectTree',
  components: { WriteButton },
  props: {
    data: { type: Object, default: null },
    ctx: { type: Object, default: null },
  },
  setup(props, { emit }) {
    const off = ref(new Set());        // 工作副本：已停用的科目码
    const base = ref(new Set());       // 服务端原值（判断有没有改动）
    const opened = ref(new Set());     // 展开的父科目码
    const kw = ref('');
    const allBooks = ref(false);
    const busy = ref(false);
    const err = ref('');
    const book = computed(() => (props.data && props.data.book) || (props.ctx && props.ctx.book) || app.book || '');
    const items = computed(() => (props.data && props.data.items) || []);
    const ro = computed(() => !shouldSendWrite(writeInfo.value));

    /** 服务端数据到位 / 保存后重载：重置工作副本（并保留展开状态，避免保存后整棵树收起来） */
    watch(items, list => {
      const s = new Set(list.filter(x => x && x.disabled).map(x => String(x.code)));
      base.value = new Set(s);
      off.value = new Set(s);
      err.value = '';
    }, { immediate: true });

    /** 建树：父级一律存在（已核对 proj_a/proj_c 862/866 条，缺父 0 条） */
    const tree = computed(() => {
      const byCode = new Map();
      for (const it of items.value) {
        const code = String(it.code);
        byCode.set(code, {
          code, name: shortOf(it.name) || code, full: String(it.name || ''),
          depth: depthOf(code), children: [], aux: it.auxRequired || [], leaves: [],
        });
      }
      const roots = [];
      for (const n of byCode.values()) {
        if (n.depth === 0) { roots.push(n); continue; }
        const p = byCode.get(n.code.slice(0, n.code.length - 2));
        if (p) p.children.push(n); else roots.push(n);   // 兜底：父缺失当根（正常数据不会走到）
      }
      const fill = n => {
        n.children.sort((a, b) => a.code.localeCompare(b.code));
        if (!n.children.length) { n.leaves = [n.code]; n.isLeaf = true; return; }
        n.isLeaf = false;
        for (const c of n.children) fill(c);
        n.leaves = n.children.reduce((s, c) => s.concat(c.leaves), []);
      };
      roots.sort((a, b) => a.code.localeCompare(b.code));
      roots.forEach(fill);
      return { roots, byCode };
    });

    const leafCodes = computed(() => tree.value.roots.reduce((s, n) => s.concat(n.leaves), []));

    function hitTree(n, k) {
      if (n.code.includes(k) || n.full.toLowerCase().includes(k)) return true;
      return n.children.some(c => hitTree(c, k));
    }

    /** 扁平化（只渲染展开的分支；搜索时命中路径自动展开） */
    const rows = computed(() => {
      const k = kw.value.trim().toLowerCase();
      const out = [];
      const walk = (n, depth) => {
        if (k && !hitTree(n, k)) return;
        const expanded = k ? true : opened.value.has(n.code);
        out.push({ ...n, depth, expanded, hasKids: n.children.length > 0 });
        if (expanded) for (const c of n.children) walk(c, depth + 1);
      };
      for (const r of tree.value.roots) walk(r, 0);
      return out;
    });

    const offCount = computed(() => off.value.size);
    const dirty = computed(() => {
      if (off.value.size !== base.value.size) return true;
      for (const c of off.value) if (!base.value.has(c)) return true;
      return false;
    });

    /** 三态：all 全启用 / some 部分 / none 全停用（父节点按全部末级算） */
    function stateOf(n) {
      let on = 0;
      for (const c of n.leaves) if (!off.value.has(c)) on++;
      return on === 0 ? 'none' : (on === n.leaves.length ? 'all' : 'some');
    }
    const ariaOf = n => { const s = stateOf(n); return s === 'all' ? 'true' : (s === 'some' ? 'mixed' : 'false'); };

    /** 点勾选框：全启用 → 整枝停用；部分/全停 → 整枝启用（父节点级联下级） */
    function toggle(n) {
      if (ro.value) return;
      const next = new Set(off.value);
      if (stateOf(n) === 'all') n.leaves.forEach(c => next.add(c));
      else n.leaves.forEach(c => next.delete(c));
      off.value = next;
    }
    function toggleOpen(n) {
      const s = new Set(opened.value);
      if (s.has(n.code)) s.delete(n.code); else s.add(n.code);
      opened.value = s;
    }
    function expandAll() { opened.value = new Set([...tree.value.byCode.values()].filter(n => n.children.length).map(n => n.code)); }
    function collapseAll() { opened.value = new Set(); }
    function enableAll() { off.value = new Set(); }

    async function save() {
      if (ro.value) return;
      if (!book.value) { err.value = '取不到当前账簿，先在上方选一个账簿'; return; }
      busy.value = true; err.value = '';
      try {
        const r = await api.settings.setSubjectsDisabled({
          book: book.value, codes: [...off.value], allBooks: allBooks.value, apply: true,
        });
        const bs = (r && r.books) || [book.value];
        const scope = bs.length > 1 ? `（${bs.length} 个账簿）` : '';
        toast(off.value.size
          ? `已保存：停用 ${off.value.size} 个科目${scope}；凭证选科目时不再列出`
          : `已保存：全部科目恢复可选${scope}`, 'ok', 6000);
        emit('reload');
      } catch (e) { err.value = friendlyError(e); toast(err.value, 'danger'); }
      finally { busy.value = false; }
    }

    const auxText = n => (n.aux || []).map(k => AUX_LABEL[k] || k).join('/');
    const statText = computed(() => `账簿 ${book.value || '--'} · 科目 ${items.value.length} · 已停用 ${offCount.value}`);

    return {
      off, opened, kw, allBooks, busy, err, book, items, ro, rows, tree, offCount, dirty, statText,
      stateOf, ariaOf, toggle, toggleOpen, expandAll, collapseAll, enableAll, save, auxText,
    };
  },
  template: `<div class="wb-st">
    <div class="wb-st__bar">
      <input v-model="kw" class="wb-st__kw" type="search" placeholder="按编码或名称筛选" aria-label="筛选科目">
      <button type="button" class="wb-btn" @click="expandAll">展开全部</button>
      <button type="button" class="wb-btn" @click="collapseAll">收起</button>
      <button type="button" class="wb-btn" :disabled="ro || !offCount" @click="enableAll">全部启用</button>
      <span class="wb-st__stat">{{ statText }}</span>
      <label class="wb-st__allbooks"><input type="checkbox" v-model="allBooks" :disabled="ro"> 同步到全部账簿</label>
      <WriteButton label="保存停用清单" primary :previewable="false" :disabled="!dirty" :busy="busy" @click="save" />
    </div>
    <p v-if="err" class="wb-st__err">{{ err }}</p>
    <div class="wb-st__list" role="tree" aria-label="会计科目树">
      <div v-for="r in rows" :key="r.code" class="wb-st__row" role="treeitem"
        :data-depth="r.depth" :data-off="stateOf(r) === 'none' ? '1' : null" :aria-level="r.depth + 1"
        :aria-expanded="r.hasKids ? (r.expanded ? 'true' : 'false') : null">
        <span v-for="i in r.depth" :key="i" class="wb-st__g" aria-hidden="true"></span>
        <button v-if="r.hasKids" type="button" class="wb-st__tw" :aria-label="r.expanded ? '收起' : '展开'" @click="toggleOpen(r)">{{ r.expanded ? '−' : '+' }}</button>
        <span v-else class="wb-st__tw wb-st__tw--leaf" aria-hidden="true"></span>
        <span class="wb-st__icon" :data-kind="r.hasKids ? 'dir' : 'leaf'" aria-hidden="true"></span>
        <button type="button" class="wb-st__cb" role="checkbox" :aria-checked="ariaOf(r)"
          :data-state="stateOf(r)" :disabled="ro" :aria-label="'启用 ' + r.code + ' ' + r.name" @click="toggle(r)"></button>
        <span class="wb-st__code">{{ r.code }}</span>
        <span class="wb-st__name">{{ r.name }}</span>
        <span v-if="r.aux && r.aux.length" class="wb-st__aux" title="NCC 里该科目要求挂辅助核算">必挂 {{ auxText(r) }}</span>
      </div>
      <p v-if="!rows.length" class="wb-st__empty">{{ items.length ? '没有匹配的科目' : '还没有科目数据' }}</p>
    </div>
  </div>`,
};
