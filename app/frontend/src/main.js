// 入口：路由 → 加载全局元数据 → 挂载外壳
import { createApp } from './vue.js';
import AppShell from './components/AppShell.js';
import { startRouter } from './router.js';
import { boot, refreshSummary, app } from './stores/app.js';
import { watch } from './vue.js';

startRouter();
const vm = createApp(AppShell);
vm.config.errorHandler = (err) => { if (typeof console !== 'undefined') console.warn('【工作台】组件异常：', err && err.message); };
vm.mount('#app');
boot();
watch(() => [app.book, app.periodInfo], () => { if (app.booted) refreshSummary(); });   // 侧栏角标随账簿 / 默认期间变化（期间已移入各模块）
