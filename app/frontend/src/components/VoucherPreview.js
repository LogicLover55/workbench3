// 凭证分录预览：借贷合计与差额；容差 0，差额 ≠ 0 即“已阻断”（文案取 /api/meta/labels#ui）
import { computed } from '../vue.js';
import { normalizeLines, balanceOf } from '../lib/guard.js';
import { tolerance, app } from '../stores/app.js';
import Money from './Money.js';
import Badge from './Badge.js';

export default {
  name: 'VoucherPreview',
  components: { Money, Badge },
  props: { lines: { type: Array, default: () => [] } },
  setup(props) {
    const ls = computed(() => normalizeLines(props.lines));
    const bal = computed(() => balanceOf(props.lines, tolerance.value));
    const ui = computed(() => (app.labels && app.labels.ui) || {});
    return { ls, bal, ui };
  },
  template: `<div class="wb-voucher">
    <table class="wb-table wb-table--entry">
      <thead><tr><th>摘要</th><th>科目</th><th data-align="right">借方</th><th data-align="right">贷方</th></tr></thead>
      <tbody>
        <tr v-for="(l, i) in ls" :key="i">
          <td>{{ l.summary || '--' }}</td>
          <td><div class="wb-cell-main">{{ l.subject || '--' }}</div><div v-if="l.aux" class="wb-cell-sub">{{ l.aux }}</div></td>
          <td data-align="right"><Money v-if="l.debit" :cents="l.debit" side="dr" /></td>
          <td data-align="right"><Money v-if="l.credit" :cents="l.credit" side="cr" /></td>
        </tr>
        <tr v-if="!ls.length"><td colspan="4" class="wb-table-empty">没有分录</td></tr>
      </tbody>
      <tfoot v-if="ls.length"><tr><td colspan="2">合计</td><td data-align="right"><Money :cents="bal.debit" side="dr" /></td><td data-align="right"><Money :cents="bal.credit" side="cr" /></td></tr></tfoot>
    </table>
    <div v-if="ls.length" class="wb-diff" :data-tone="bal.blocked ? 'danger' : 'ok'" role="status">
      <span>{{ bal.blocked ? '借贷差额' : (ui.balancedLabel || '') }}</span>
      <Money :cents="bal.diff" />
      <Badge v-if="bal.blocked" :label="ui.blockedLabel || ''" tone="danger" solid />
    </div>
    <p v-if="bal.blocked" class="wb-rule" data-tone="danger">容差为 0：借贷必须完全相等，差 {{ Math.abs(bal.diff) }} 分即不会写入 NCC，需人工核对后重新生成。</p>
  </div>`,
};
