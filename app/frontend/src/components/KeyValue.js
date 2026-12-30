// 字段表：只按文本渲染（禁止 HTML）
//   P4 二次修订：字段名与代码值经 /api/meta/labels#fieldNames 显示中文（fieldName(app.labels, k)）
//   P4 三次修订（11-26 13:38）：不再把嵌套对象拼成「键：值；键：值」一行（原 objectText(app.labels, v) 摘要）——
//     改为分组的两列字段表（标签｜值）：顶层标量一组，嵌套对象各成一组（组标题为字段中文名），对象数组成小表；
//     金额（*Cents / *_cents / cents）用 Money 按元显示，空值显示「--」；易税状态等代码值显示中文名，悬停看原码。
import { computed } from '../vue.js';
import { kvModel } from '../lib/labels.js';
import { app } from '../stores/app.js';
import Money from './Money.js';

export default {
  name: 'KeyValue',
  components: { Money },
  props: {
    data: { type: [Object, Array], default: null },
    exclude: { type: Array, default: () => [] },
    names: { type: Object, default: () => ({}) },
    raw: { type: Boolean, default: false },   // 配置 / 服务原文：字段名仍译中文，值按原文显示（含配置键名、路径、版本号等标识）
  },
  setup(props) {
    const m = computed(() => kvModel(app.labels, props.data, { exclude: props.exclude, names: props.names }));
    const hasMain = computed(() => m.value.rows.length > 0);
    const empty = computed(() => !m.value.rows.length && !m.value.groups.length);
    return { m, hasMain, empty };
  },
  template: `<div class="wb-kvg" v-if="!empty">
    <table v-if="hasMain" class="wb-kvt" data-group="main">
      <caption v-if="m.groups.length" class="wb-kvg__title">基本信息</caption>
      <tbody><tr v-for="it in m.rows" :key="it.k" :data-key="it.k">
        <th class="wb-kvt__k" scope="row">{{ it.name }}</th>
        <td class="wb-kvt__v" :data-kind="it.cell.kind" :data-raw="raw ? '1' : null" :title="it.cell.title || null"><Money v-if="it.cell.kind === 'money'" :cents="it.cell.cents" /><template v-else>{{ it.cell.text }}</template></td>
      </tr></tbody>
    </table>
    <section v-for="g in m.groups" :key="g.k" class="wb-kvg__grp" :data-level="g.level" :data-key="g.k">
      <p class="wb-kvg__title">{{ g.title }}<span v-if="g.count != null" class="wb-kvg__n">{{ g.count }} 条</span></p>
      <div v-if="g.table" class="wb-kvt-wrap"><table class="wb-kvt wb-kvt--list">
        <thead><tr><th v-for="c in g.table.cols" :key="c.k" :data-align="c.money ? 'right' : null">{{ c.name }}</th></tr></thead>
        <tbody><tr v-for="(r, i) in g.table.rows" :key="i"><td v-for="(cell, j) in r" :key="j" :data-kind="cell.kind" :data-align="cell.kind === 'money' ? 'right' : null" :title="cell.title || null"><Money v-if="cell.kind === 'money'" :cents="cell.cents" /><template v-else>{{ cell.text }}</template></td></tr></tbody>
      </table><p v-if="g.table.total > g.table.rows.length" class="wb-kvg__more">共 {{ g.table.total }} 条，显示前 {{ g.table.rows.length }} 条</p></div>
      <table v-else class="wb-kvt"><tbody><tr v-for="it in g.rows" :key="it.k" :data-key="it.k">
        <th class="wb-kvt__k" scope="row">{{ it.name }}</th>
        <td class="wb-kvt__v" :data-kind="it.cell.kind" :data-raw="raw ? '1' : null" :title="it.cell.title || null"><Money v-if="it.cell.kind === 'money'" :cents="it.cell.cents" /><template v-else>{{ it.cell.text }}</template></td>
      </tr></tbody></table>
    </section>
  </div>
  <div v-else class="wb-state" data-state="empty">没有字段</div>`,
};
