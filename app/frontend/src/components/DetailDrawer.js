// 右侧详情抽屉（非模态：列表 J/K 仍可切换；Esc 由页面关闭）
import PageState from './PageState.js';

export default {
  name: 'DetailDrawer',
  components: { PageState },
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: '' },
    code: { type: String, default: '' },
    meta: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
    error: { type: String, default: '' },
    /** 2026-12-21 F6：抽屉带「去处理」动作；当天实测后「看口径」按钮已按用户要求删除 */
    nextLabel: { type: String, default: '' },
  },
  emits: ['close', 'next'],
  template: `<aside v-if="open" class="wb-drawer" data-slot="drawer" role="complementary" :aria-label="title || '详情'">
    <header class="wb-drawer__head">
      <div class="wb-drawer__code" v-if="code">{{ code }}</div>
      <h2 class="wb-drawer__title">{{ title }}</h2>
      <div class="wb-drawer__meta" v-if="meta.length"><span v-for="(m, i) in meta" :key="i">{{ m }}</span></div>
      <button type="button" class="wb-drawer__close" aria-label="关闭详情" @click="$emit('close')">×</button>
    </header>
    <div class="wb-drawer__body">
      <PageState v-if="loading" state="loading" />
      <PageState v-else-if="error" state="error" :message="error" />
      <slot v-else></slot>
    </div>
    <footer class="wb-drawer__foot">
      <!-- 2026-12-08：去掉了「J/K 上下条 · Enter 处理 · Esc 关闭」快捷键提示（用户：没必要，
           反而占位置、干扰判断）。快捷键本身保留，只是不再在详情页里教人。
           动作按钮由父级传入，这里只留按钮本身。 -->
      <!-- 2026-12-21 F6：抽屉带「去处理」（按页面映射下一步）；「看口径」实际使用后确认没必要，已删除 -->
      <button v-if="nextLabel" type="button" class="wb-btn" @click="$emit('next')">{{ nextLabel }}</button>
      <slot name="actions"></slot>
    </footer>
  </aside>`,
};
