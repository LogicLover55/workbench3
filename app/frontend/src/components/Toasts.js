// 全局提示（替代原生 alert）
import { app, dismissToast } from '../stores/app.js';

export default {
  name: 'Toasts',
  setup() { return { app, dismissToast }; },
  template: `<div class="wb-toasts" role="status" aria-live="polite">
    <div v-for="t in app.toasts" :key="t.id" class="wb-toast" :data-tone="t.tone">
      <span>{{ t.text }}</span><button type="button" class="wb-toast__x" aria-label="关闭提示" @click="dismissToast(t.id)">×</button>
    </div>
  </div>`,
};
