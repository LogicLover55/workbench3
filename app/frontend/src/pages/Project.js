// 项目维护：合同档案（2026-12-20 阶段 3）—— 左侧「项目资金 · 项目维护」
// 表单一整块在 components/ProjectProfile.js（tab.component）；本页只负责挂路由。
import { definePage } from './_page.js';
import ProjectProfile from '../components/ProjectProfile.js';

export default definePage({
  name: 'project',
  title: '项目维护',
  period: false,
  tabs: [
    { key: 'profile', label: '合同档案', component: ProjectProfile, period: false, load: () => Promise.resolve({}) },
  ],
});
