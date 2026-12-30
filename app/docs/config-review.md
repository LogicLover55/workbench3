# 硬编码迁移与开发环境核对

## 已改动的入口

| 位置 | 规则来源 | 验证办法 |
| --- | --- | --- |
| [T0 诊断](../tools/diag_t0.js)和[票号分类](../tools/diag_t0c.js) | 与正式匹配共用 [proIdWhitelist](../backend/domain/rules/invoiceMatch.js)，按 books.json 的 yishui.proId 取值。两脚本仍需私有测试库，路径相对于脚本定位 | 新增账簿后 T0 能读到新项目号。成本统计的 9010、9011 不得自动纳入 T0 |
| [易税成本](../backend/fetchers/v1/yishui_coststat.mjs)和[发票明细](../backend/fetchers/v1/yishui_invdetail.mjs) | [抓取配置](../config/rules/yishui-projects.json)显式列出允许的账簿，由[纯函数](../backend/domain/rules/yishuiProjects.js)生成各自范围。主项目号、全名从账簿读取，额外成本项目独立声明 | 保留原有六个成本项目、五个明细全名及顺序。严禁跨主体带入明细。新增账簿不会自动抓取。旧脚本读取的 yishui_projects.json 变量从未用于筛选，现已移除 |
| 读模型、月结读写、辅助余额命令的默认账簿 | [books.json](../config/books.json) 的 scope.defaultBook 和 [bookScope](../backend/domain/rules/bookScope.js) | 已指定时必须属于启用范围。旧配置没有此项才选第一本已启用账簿。迁移私有配置前**显式填写并确认默认账簿**，禁用它之前先改默认值。参数刷新凭证按登记项校验，兼容下划线和数字 |
| [凭证候选](../backend/app/queries/services/voucherDraftService.js)的 pending | [status.json](../config/rules/status.json) 的 inScopeCode 和 todoGroups 中的 voucher 组 | 组必须唯一，成员不能重复、缺失或指向终态。仍查询已存状态，排查实时差异时需另核对最近一次重算 |
| [财务看板](../backend/app/queries/finance.js)与 [NCC 辅助余额](../backend/fetchers/v1/ncc_aux.js) | [看板科目](../config/rules/finance-board.json)共用职工借款、应付明细。SQL 用参数传入查询条件，卡片注释引用同一科目 | 更换测试科目，核对借贷方向、应收净额与成本合计。错误前缀、重叠范围、重复代码、通配符应拒绝启动 |
| [驾驶舱汇总及下钻](../backend/app/queries/board/metrics.js) | [九项科目前缀及方向](../config/rules/dashboard.json)由[余额规则](../backend/domain/rules/dashboard.js)统一计算。从首个有数据期间到截止月，在期间范围内只取末级科目 | 调整成本前缀，同时核对卡片和构成合计。应收按借减贷，应付和应交税费按贷减借。收、付、头寸各有范围，成本、费用和税金的前缀不能重叠 |
| [转账候选与已发匹配](../backend/domain/transferCandidates.js) | [候选词典](../config/rules/transfer-candidates.json)定义源表、项目和类别正则。[分类器](../backend/domain/rules/transferCandidates.js)先按 [powerMark](../config/rules/transfer-boards.json) 分主体，再匹配项目 | 同名项目不可跨主体回落。账簿别名沿用原候选键，多个项目同时命中时列入问题清单。候选识别不授予发起权限 |
| [定时凭证预演](../backend/worker/jobs.js) | 按 [status.json](../config/rules/status.json) 的 `inScopeCode` 和 `flow.voucherAbsent` 状态、动作三项参数查询 | 待录入、动作不同、范围外的单据不入选。已登记动作必须有执行角色 |
| [会话刷新](../backend/ops/ncc-session.js)、[辅助查询](../backend/localwrite/aux_lookup.js)、[参照查询](../backend/app/queries/services/refService.js)和[旧版只读查询](../backend/fetchers/v1/ncc_query.js) | 未传账簿时读取登记的默认账簿。旧版查询还要核对本地快照的账簿键、PK 和可用的组织信息 | 禁用默认账簿或快照冲突时不能任取第一条。科目和凭证类型的专属 PK 仍只属于原账簿 |
| [自动采集](../backend/localwrite/collect_auto.js)和[抵扣](../backend/localwrite/deduction_auto.js) | [易税状态配置](../config/rules/yishui-status.json)分别登记 `collected` 和 `canDeduct` | 自动抵扣只处理已保存未采集及已采集待提交两种状态。未知状态、重复阶段及缺失阶段拒绝启动 |
| [旧 OA 表单抓取](../backend/fetchers/v1/oa_form_fetch.js)和[接口样本](../tools/p3_samples.js) | 用启用账簿范围构建索引。样本下钻的期间和科目取自默认账簿同一张有效凭证 | 无有效账簿或下钻样本时报告原因，不拼接不存在的期间与科目组合 |
| [收款](../backend/localwrite/oa_receipt.js)、[借款](../backend/localwrite/oa_loan.js)、[辅助档案](../backend/app/queries/services/auxHealthService.js)与 [NCC 余额](../backend/fetchers/v1/ncc_balance.js) | 共用启用范围与默认账簿。查询前核实表单映射、快照主键和组织。业务草稿按自身账簿核对 | [反例](../tests/rules/contextBooks.test.js)验证禁用、跨组织、未知账簿和缺失映射。会话缺少 PK 时停止刷新 |

在 `app` 目录执行以下命令。测试使用公开规则、内存 SQLite 和模拟返回值，不访问真实系统。

```sh
node --test tests/rules/config.test.js tests/rules/projects.test.js tests/rules/financeBoard.test.js tests/rules/dashboard.test.js tests/rules/transferCandidates.test.js tests/rules/workerBook.test.js tests/integration/lineAdoption.test.js tests/rules/contextBooks.test.js tests/rules/sampleBooks.test.js
```

## 易税旧明细与调项

[每日同步](../backend/localwrite/syncDaily.js)先核对同一源 ID 的项目和账簿，再去重。历史明细缺少源 ID 时，按票号、项目、报账单号、期间、凭证号、价税合计认领唯一匹配的旧记录，同次更新补回源 ID。另一条同额明细有不同 ID 时独立保留。按源 ID 或六字段匹配出多个可更新行时停止，避免把抵扣额写到任意一行。

同一来源行在原项目内可变更期间和凭证号。项目或账簿冲突会触发 `YISHUI_LINE_SCOPE_CONFLICT`，普通同步不自动改归属。若上游确实调项，先核对源 ID、原项目与新项目、两个账簿及关联凭证，再由有权限的业务流程单独更正归属并留痕，核对后重新同步。不能用改默认账簿、删旧行或重发外部请求代替调项。

## 私有环境核对

升级时要同时带上新增规则和清单，按实际账簿替换示例配置。保留 [F-080、F-086](../backend/app/configValidators/core.js) 对已核实项目的回归校验。公开版不含私有 `costtype_fix.js`。专属凭据、PK 和项目号须跟随核实过的组织，不能随查询默认值改变。

## 开发和正式环境

公开版没有 `start-clean.cmd`。在 app 目录用 `npm run dev` 启动[独立预览](../tools/dev_preview.js)，只监听 127.0.0.1，默认端口 8899。若端口被占用会给出提示和非零退出码，可用 `npm run dev -- --port 8898` 重选。总览、单据、发票和凭证列表使用演示响应，未实现的接口不可用。只读取白名单静态资源，拒绝修改请求、外部来源和路径跳转，不加载正式配置、数据库或调度器。

[预览测试](../tests/integration/devPreview.test.js)使用模拟请求，不占用端口。正式启动脚本和私有客户端未包含在公开版中，切换预览端口不会改变正式服务。

备份文件和常见运行目录的 JSON 已加入忽略规则。提交前用 `git diff --cached --name-only` 核对路径，尤其注意已受版本控制的文件。忽略规则不能检测配置中的真实业务内容。
