# 硬编码迁移与开发环境核对

## 已改动的入口

| 位置 | 规则来源 | 验证办法 |
| --- | --- | --- |
| [T0 诊断](../tools/diag_t0.js)和[票号分类](../tools/diag_t0c.js) | 与正式匹配共用 [proIdWhitelist](../backend/domain/rules/invoiceMatch.js)，按 books.json 的 yishui.proId 取值。两脚本仍需私有测试库，路径相对于脚本定位 | 新增账簿后 T0 能读到新项目号。成本统计的 9010、9011 不得自动纳入 T0 |
| [易税成本](../backend/fetchers/v1/yishui_coststat.mjs)和[发票明细](../backend/fetchers/v1/yishui_invdetail.mjs) | [抓取配置](../config/rules/yishui-projects.json)显式列出允许的账簿，由[纯函数](../backend/domain/rules/yishuiProjects.js)生成各自范围。主项目号、全名从账簿读取，额外成本项目独立声明 | 保留原有六个成本项目、五个明细全名及顺序。严禁跨主体带入明细。新增账簿不会自动抓取。旧脚本读取的 yishui_projects.json 变量从未用于筛选，现已移除 |
| 读模型、月结读写、辅助余额命令的默认账簿 | [books.json](../config/books.json) 的 scope.defaultBook 和 [bookScope](../backend/domain/rules/bookScope.js) | 已指定时必须属于启用范围。旧配置没有此项才选第一本已启用账簿。迁移私有配置前**显式填写并确认默认账簿**，禁用它之前先改默认值。参数刷新凭证按登记项校验，兼容下划线和数字 |
| [凭证候选](../backend/app/queries/services/voucherDraftService.js)的 pending | [status.json](../config/rules/status.json) 的 inScopeCode 和 todoGroups 中的 voucher 组 | 组必须唯一，成员不能重复、缺失或指向终态。仍查询已存状态，排查实时差异时需另核对最近一次重算 |
| [财务看板](../backend/app/queries/finance.js)与 [NCC 辅助余额](../backend/fetchers/v1/ncc_aux.js) | [看板科目](../config/rules/finance-board.json)共用职工借款、应付明细。SQL 用参数传入查询条件，卡片注释引用同一科目 | 更换测试科目，核对借贷方向、应收净额与成本合计。错误前缀、重叠范围、重复代码、通配符应拒绝启动 |

在 app 目录执行 `node --test tests/rules/config.test.js tests/rules/projects.test.js tests/rules/financeBoard.test.js`。测试覆盖公开规则、纯函数、查询参数和输出，未调用抓取客户端。旧配置升级时需一并带上新增的规则文件和清单项，先按私有账簿替换示例配置，不能把脱敏项目号直接用于真实抓取。

## 仍需逐项核对

下面的条目基于公开源码，按写错目标、统计偏差、工具漂移的风险排序。

1. **项目与组织身份。** [transferCandidates.js](../backend/domain/transferCandidates.js) 的 PROJECTS、DL_MARK、[旧 OA 表单抓取](../backend/fetchers/v1/oa_form_fetch.js)的账簿数组仍含名称和正则。先区分候选项目与已开账簿，再迁入具名配置，校验正则和优先级。用同名不同主体、缺主体和多候选检验拒绝误配。保留 [core.books](../backend/app/configValidators/core.js) 的 F-080、F-086 回归保护。公开目录没有 costtype_fix.js，私有脚本的 PRO_ID 应从待处理票的已核实账簿取值，预演时对照远端项目，冲突即停。
2. **外部默认值。** [会话刷新](../backend/ops/ncc-session.js)、[辅助查询](../backend/localwrite/aux_lookup.js)、[refService](../backend/app/queries/services/refService.js)、[ncc_query](../backend/fetchers/v1/ncc_query.js) 和 [worker](../backend/worker/jobs.js) 仍有 proj_a。先区分“未传账簿”与“凭据或科目 PK 只属于某本账簿”。前者可接默认账簿，后者须核验组织和账簿 PK 后再用，不能随默认值漂移。
3. **状态与动作。** [凭证预演](../backend/worker/jobs.js) 只查待生成和生成动作的组合，不包含待录入。应从 status.flow.voucherAbsent 取二元组并校验可执行动作。[statusModel](../backend/app/queries/statusModel.js) 的草稿优先级和 [P4](../backend/api/p4/readModel.js) 的活动草稿集合要用同一批合并草稿、历史已入账草稿和撤销样本比对后再合并。工作台旧版计数属性仍保留各状态名称供旧接口使用。
4. **科目口径。** [驾驶舱](../backend/app/queries/board/metrics.js) 的 5501、6602、6603、6403、1122、2202 等按叶子科目汇总，部分与财务看板的精确科目或前缀不同。逐指标登记方向、是否只取叶子和期间范围，汇总及下钻成对迁移，检查父子科目不会双计。凭证模板里的必填辅助项另做借贷平衡及客商校验。
5. **示例工具。** [p3_samples](../tools/p3_samples.js) 的四本账簿与 6001 是样本选择条件。用登记账簿和当前期间的实际可用科目生成样本，没有样本时显式报告。不要让工具写回业务配置。

## 开发和正式环境

公开版没有 start-clean.cmd。私有启动脚本应读取与 [server.js](../backend/server.js) 相同的最终端口，检查失败时打印占用端口和退出码。开发环境用独立目录和合成数据，核对数据路径、外部写禁用和调度关闭后再启动。切换端口本身不能隔离写入。公开测试不启动服务，也不需要占用 8888。

备份文件和常见运行目录的 JSON 已加入忽略规则。提交前用 `git diff --cached --name-only` 核对路径，尤其注意已受版本控制的文件。忽略规则不能检测配置中的真实业务内容。
