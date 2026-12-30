// 徽标：tone 只给语义（ok/warn/danger/muted/info），颜色由主题 CSS 变量决定
export default {
  name: 'Badge',
  props: {
    label: { type: [String, Number], default: '' },
    tone: { type: String, default: 'muted' },
    code: { type: [String, Number], default: null },
    solid: { type: Boolean, default: false },
  },
  template: `<span class="wb-badge" :data-tone="tone" :data-solid="solid ? '1' : null"
    :data-code="code !== null && code !== '' ? String(code) : null">{{ label }}</span>`,
};
