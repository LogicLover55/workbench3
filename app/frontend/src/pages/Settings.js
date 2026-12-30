// 设置：3.0 服务与文案字典、健康、配置、规则、账簿、备份、科目、NCC 会话、辅助核算体检、规则日志
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { app } from '../stores/app.js';
import SubjectTree from '../components/SubjectTree.js';
import CalibersPanel from '../components/CalibersPanel.js';
import BooksPanel from '../components/BooksPanel.js';
import OperationLogPanel from '../components/OperationLogPanel.js';

const kv = (key, label, load) => ({ key, label, load, kind: 'kv', raw: true });   // 配置 / 健康 / 会话等原文
const tb = (key, label, load, rows) => ({ key, label, load, rows: rows || (d => findArray(d)) });

export default definePage({
  name: 'settings',
  title: '设置',
  tabs: [
    { key: 'service', label: '服务状态', kind: 'kv', raw: false,
      load: () => Promise.resolve({ health: app.health, endpoints: (app.endpoints || []).length }),
      rows: d => {
        const h = d.health || {};
        const ew = h.externalWrite || {};
        return {
          '运行状态': h.ok ? '正常' : '有异常，请查看「健康」',
          '版本': h.version || '--',
          '服务地址': h.port ? '127.0.0.1:' + h.port : '--',
          '数据库': h.db || '--',
          '写操作': ew.enabled ? '已开启（提交后会真正写入 NCC / 易税 / OA）' : '未开启（只读，不会改动外部系统）',
          '金额容差': Number(h.toleranceCents || 0) === 0 ? '0 元（分毫不差）' : (h.toleranceCents + ' 分'),
          '可用接口': d.endpoints + ' 项',
        };
      } },
    { key: 'labels', label: '文案字典', kind: 'kv', raw: true, load: () => api.meta.labels() },
    kv('health', '健康', () => api.settings.health()),
    kv('config', '配置', () => api.settings.config()),
    kv('rules', '规则', () => api.settings.rules()),
    // 2026-12-20 阶段 7：账簿页签升级为组件（已配置账套一览 + 新建账套向导）
    { key: 'books', label: '账簿', component: BooksPanel, period: false, load: () => api.settings.books() },
    tb('backups', '备份', () => api.settings.backups()),
    // 2026-12-11（用户要求）：科目页改树形 + 勾选框，停用用不到的科目，凭证选科目时不再列出。
    //   数据仍取 GET /api/settings/subjects（多带 disabled / disabledCount），保存走
    //   POST /api/settings/subjects/disabled（只写 v3_subject_disabled 本地表）。
    { key: 'subjects', label: '科目', component: SubjectTree, load: ctx => api.settings.subjects(ctx) },
    kv('ncc', 'NCC 会话', () => api.settings.nccSession()),
    kv('aux', '辅助核算体检', ctx => api.settings.auxHealth(ctx)),
    // 2026-12-10 Q6：补辅助档案（现查 NCC 并回写本地 ncc_ref）。
    //   为什么需要：3.0 组 NCC 报文只认本地 ncc_ref（客商仅 13 条），没见过的客商一律阻断
    //   「本地缓存无精确同名」。2.1 是三级兜底（本地 → skill 已用档案 → 现查），这里补上第二三级。
    { key: 'auxfill', label: '补辅助档案', kind: 'kv', raw: false,
      load: () => api.settings.auxHealth({}),
      rows: d => ({
        '体检结论': (d && (d.note || d.hint)) || '点「补辅助档案」：检查待写草稿里缺少的人员 / 客商 / 班组 / 项目，逐个到 NCC 查找并保存到本地',
        '查档顺序': '① 先查本地档案 ② 再查工作台用过的档案 ③ 都没有时到 NCC 实时查询',
        '判定口径': '只认名称完全一致的档案；名字相近的会列出来让你确认，不会自动挑一个，避免挂错单位',
        '查不了的类型': '班组暂不支持实时查询，会直接提示「无法查询」',
        '前置': 'NCC 登录有效（顶栏「刷新 NCC 会话」）；每条约 1–3 秒',
      }),
      writes: [{ key: 'settings.auxFill', scope: 'page' }] },
    // 2026-12-11 用户第 4 条：借款单「收款信息」子表补抓。
    //   为什么需要：项目借款凭单的收款单位在子表「收款信息」里，不在主表。3.0 同步只抓主表，
    //   于是 11-30 之后新完成的借款单没有 payee_company → 草稿只能判定为「职工借款（申请人）」，
    //   而同为借款的 014 因为 2.1 时期抓过明细，能正确挂「应付账款 + 收款单位客商」。
    { key: 'loanpayee', label: '借款单收款信息', kind: 'kv', raw: false,
      load: () => api.settings.auxHealth({}),
      rows: d => ({
        '用途': '从借款单的「收款信息」里读取收款单位 / 实际收款人 / 收款金额，重新生成草稿后借款才能挂对客商',
        '判定口径': '收款人是公司 → 记「应付账款」并挂客商；空白或是个人 → 记「职工借款」并挂申请人',
        '抓取范围': '借款类型且还没抓过的单据（可重复点）；查过但 OA 里本来就空的，7 天内不再抓',
        '不覆盖': '人工填过的内容不改（以你填的为准）',
        '前置': 'Chrome 里已登录 OA；每张约 1–2 秒',
        '补完后': '到「凭证草稿」对相应草稿点「重新生成」才会更新分录（已生成的草稿不会自动变）',
      }),
      writes: [{ key: 'settings.loanPayee', scope: 'page' }] },
    // 2026-12-10（用户要求「以后经常要用」）：形式发票真写已接通。
    //   二维：① 只预演（算计划，不写易税）② 真建票并提交（金额图 → 易税 T0 录入 → 采集 → 抵扣 → bookKeep）。
    //   前置：调试 Chrome（9222）里已登录易税；票建成易税侧删不掉，所以执行方式默认预演、真写需显式选。
    { key: 'forminvoice', label: '形式发票', kind: 'kv', raw: false,
      load: () => api.settings.formInvoiceProjects(),
      rows: d => ({
        '可用项目数': d && d.total,
        '数据来源': (d && d.source === 'live') ? '易税项目（实时核对）' : '本地常用项目清单（配置文件里的 9 个）',
        '项目清单': ((d && d.common) || []).map(p => p.proName + (p.book ? '' : '（工作台不跑）')).join('；'),
        '录入内容': '易税项目 · 形式发票金额 · 期间 · 凭证号 · 成本费用科目 · 开票日期',
        '能做什么': '预演：只算计划（项目 / 票号 / 易税费用类型 / 记账科目），不写易税。真建票：生成金额图 → 在易税手工录入 → 采集到项目 → 算抵扣额 → 提交（期间 / 凭证号 / 费用类型），每步都自动核对；单张约 20–40 秒',
        '操作前': 'Chrome 里已登录易税（yishui.example.com:18080）；费用类型按末级科目码匹配，匹配不到时先换末级成本费用科目',
        '注意': '票在易税里建好后删不掉：期间 / 凭证号 / 金额 / 科目请先核对；中途失败会返回票号和已完成步骤，不要重复建票',
      }),
      writes: [{ key: 'settings.formInvoice', scope: 'page' }] },
    tb('rulelog', '规则日志', () => api.settings.ruleLog()),
    // 2026-12-21 B5/C3：操作记录（按批聚合 + 重复操作提示）
    { key: 'oplog', label: '操作记录', component: OperationLogPanel, period: false, load: () => Promise.resolve({}) },
    // 2026-12-20 阶段 5：口径说明（搜索 + 按范围分组 + 就地抽屉 + 离线导出；深链 ?tab=calibers&k=K-74）
    { key: 'calibers', label: '口径说明', component: CalibersPanel, period: false, load: () => Promise.resolve({}) },
  ].map(t => ({ ...t, writes: t.writes || (t.key === 'ncc' ? [{ key: 'settings.refreshNcc', scope: 'page' }] : []) })),
});
