# 前端复测与职责划分

在 `app` 目录执行 `node --test "tests/frontend/*.test.js" "tests/rules/statusViews.test.js"`。用例使用合成行、可控的异步请求和仓库自带的 Vue，无需数据库、浏览器或打包工具。确认框测试用 Vue 内存渲染器挂载实际组件，批次写入测试在 HTTP 层注入内存响应。浏览器焦点和打印排版需单独核对。

## 单据状态

[steps.js](../frontend/src/lib/steps.js) 优先读单据的 `statusView`，没有这个字段的接口回退到 `/api/meta/labels` 中的 `status`。终态不再提示待处理或显示历史阻断标签，免流程的步骤显示跳过。未知状态保留阻断提示。新增待办状态可以参与计数，尚未定义具体步骤时不推测进度。

- [总览待办](../frontend/src/pages/Index.js) 按 [分面](../frontend/src/pages/_facets.js) 中非终态且 `todo` 为真的状态计数。状态卡覆盖当前范围的全部数据，保留未知码和同名多值下钻。OA 单据页的主数字仍是当前范围总数。
- 三栏待办使用服务端聚合，单据详情用接口返回的 `steps` 和阻断项。凭证三段按 `chain` 事实显示，转账候选用自己的六段。未改 OA 已闭环单据补传发票等专用操作条件。

## 页面、表格和写前确认

| 场景 | 原来的表现 | 修改和验收点 |
| --- | --- | --- |
| A 已缓存，切到 B，再在 B 返回前切回 A | A 命中缓存直接返回，B 的迟到数据或错误能覆盖 A | [pageLoader.js](../frontend/src/lib/pageLoader.js) 每次加载都更新请求序号。命中缓存立即结束加载，旧请求不能改数据、错误、分页或新请求的加载状态。失效只丢弃回包，不中止服务器任务。 |
| 关闭再打开同一行，或写后重拉 | 旧详情响应能覆盖新数据 | [useRowDrawer.js](../frontend/src/lib/useRowDrawer.js) 负责打开、刷新和关闭。响应同时核对打开状态、行键与版本号。刷新优先取新行，离开筛选范围后仍可用详情更新链路。 |
| 切换列键相同的两张表 | 新表首个请求沿用了旧排序、每页行数，列显隐也能串表 | [useTableColumns.js](../frontend/src/lib/useTableColumns.js) 负责排序、列显隐和持久化。切换表时同步清空表头排序，页面在首个请求前恢复本表分页配置。 |
| 勾选一行，刷新后同一行已不可选 | 复选框变灰，批量操作仍拿到这条记录 | [useTableSelection.js](../frontend/src/lib/useTableSelection.js) 按当前表的行键和可选条件重算选择。全选只影响已显示的行，保留范围外仍有资格的选择。仅重建数组不重复通知，同键换了行对象会通知。批量表应提供稳定、唯一的 `rowKey`。 |
| 从抽屉打开确认框，在面板内按一次 Esc | 面板先关闭，按键继续传到页面，使抽屉也关闭 | [ConfirmPanel.js](../frontend/src/components/ConfirmPanel.js) 在面板内截住 Esc，忙时禁用取消。[页面](../frontend/src/pages/_page.js) 的键盘处理也检查忙碌状态，重复确认和替换正在执行的操作会被拦住。页签失活、长任务主动收起仍按原流程处理。 |
| 连续对两批记录打开同一个确认动作 | 旧预演能覆盖新金额，金额未返回时空输入也可通过 | 页面按预演版本丢弃迟到结果和错误。确认前检查金额、候选和刷新说明是否就绪。 |
| 批量暂存和生成凭证预演 | 忙时仍可点击遮罩或取消，重复确认缺少方法级保护 | [BatchConfirm.js](../frontend/src/components/BatchConfirm.js) 复用原弹层样式和无参数的确认、取消事件。遮罩、取消、Esc 和确认均检查忙碌状态，写入方法再次检查。 |

公开版 `frontend/src` 未找到原生 `confirm()` 调用。重复的自制弹层来自 [委托付款](../frontend/src/pages/EntrustPay.js) 和 [转账批次](../frontend/src/components/TransferDocBatch.js)。两页通过插槽保留原有金额复输、日期、草稿提示和预演明细。通用写操作继续走 `ConfirmPanel` 与 `WriteButton`，前端防连点仍需配合服务端幂等校验。

## 后续拆分与样式

保留 `definePage(def)`、`useTab()` 和本地 ES 模块。下一步可把 `_page.js` 的 `whereOf`、`pgParams`、期间和搜索监听集中到 `usePageQuery`，由它生成供请求和缓存键共用的查询快照。切账簿、改期间、换筛选和深链恢复各测一次页码和排序。[DataTable](../frontend/src/components/DataTable.js) 仍负责键盘和分批渲染，特殊业务列可先用已有 `cell-<列键>` 插槽。

本次未改 CSS。后续可在 [base.css](../frontend/src/styles/base.css) 中集中维护 `.wb-btn[data-variant]` 的默认、主要、弱化、危险和禁用态。标签先共用 `.wb-badge[data-tone]`，保留业务含义和可见文字。空态统一为主提示和可选辅助说明，表格保留原有 `td` 与 `colspan`。用 [mockup.css](../frontend/src/theme/mockup.css) 现有的 `--wb-cell-px`、`--wb-cell-py` 控制两档密度，局部表格只覆盖这两个变量。核对窄屏、长标签、空列表和抽屉表格，独立的 `print-view.css` 另用固定纸宽样张校验。
