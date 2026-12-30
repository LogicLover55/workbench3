# 单据状态、异常和月结的核对记录

## 本次修复

[状态规则](../backend/domain/rules/status.js)的 `createStatusReader(R)` 按一批单据使用同一份配置。输入已经组装好的单据上下文，`evaluate(ctx)` 调用原有状态机及异常派生规则，返回状态、展示标记、原始异常和活动异常。`viewOf(code)` 也可单独查询状态标记。两者都不读写数据库。

| `statusView` 字段 | 含义 |
| --- | --- |
| `known` | 状态是否已登记。未知或计算失败时四个标记都是 false，已有阻断仍可查 |
| `terminal` | [状态配置](../config/rules/status.json)中分组为 `done` |
| `exempt` | 已终结且属于 `exemptStates`，整条办理链路显示跳过 |
| `todo` | 未终结且配置标记为待办 |

[工作台](../backend/app/queries/workbench.js)列表、单据详情、[核实上下文](../backend/app/queries/oaVerifyContext.js)及 [P4 单据链路](../backend/api/p4/aggregates.js)均提供 `statusView`。[元数据接口](../backend/app/metaLabels.js)的 `status[code]` 补充 `exempt`，保留 `group` 和 `todo`。

* [statusModel](../backend/app/queries/statusModel.js) 保留 `ctx.exceptions` 和 `exceptionModel().items` 供同步与追溯。同一张票的同类异常只计一次，优先关联仍需跟进的单据。仅关联终态的派生异常不再挂到单据。原有已处置记录和独立异常沿用原状态。
* 凭证逐张平衡时仍可能合计超占。例如 100 分单据挂两张各自平衡的 60 分和 41 分凭证。为保留原有防重复核查，[异常配置](../config/rules/exceptions.json)以 `alertAfterClosure` 指定这条独立提示。已闭环且非免流程时，异常中心仍可见，标为 `auditAlert`。已处置的不重开，单据不会重新进入待办，月结不新增拦截。
* [P4 读模型](../backend/api/p4/readModel.js) 与 statusModel 共用 `voucherAllocations`。分摊额缺失时回退有效单据金额，显式 0 保留。超占仍由[原规则](../backend/domain/rules/exceptions.js)判断，看板按[原有分类](../config/todo-board.json)展示。
* P4 链路的 `exceptions` 只含活动派生异常，`rawExceptions` 保留原始结果。详情按当前单据过滤全局发票原因，不删除其他单据的阻断。免流程单据保留金额和来源，已闭环单据若仍有异常节点则显示未知，避免把异常标为办理成功。

## 合并草稿和后续补票

两套读模型共用 [draftSelection.js](../backend/domain/rules/draftSelection.js)。[status.json](../config/rules/status.json) 的 `draftRank` 定义优先级。查询按草稿 `id` 升序读，同分保留第一条。主单 `oa_id` 与合并清单 `oa_ids` 在每条草稿和绑定内去重，合并清单损坏时保留主单，独立绑定仍分别计数。

历史最高阶段保留已写入或已记账记录。补票进度单独从 `draftPendingStatuses` 和 `draftExportedStatus` 中选择，旧记录不会遮住本轮新草稿。作废与异常目前同为零级，作废只保留历史，异常仍可参与活动选择。作废草稿不产生借贷不平告警。

## 复现与验收

在仓库根目录运行 `node --test app/tests/rules/statusViews.test.js app/tests/rules/draftSelection.test.js app/tests/rules/config.test.js`。用 Node.js 24.24.0 执行[读模型对照](../tests/rules/statusViews.test.js)、[草稿选择](../tests/rules/draftSelection.test.js)和配置反例。内存替身向两个读模型返回相同的合成行。测试包含[口径审计](../tools/audit_caliber_conflicts.js)的 `auditModel`，不连接数据库，不启动服务。未验证真实 SQL、存量数据分布或外部写入。

| 合成输入 | 修复前在 `790d98c` 上的观察 | 当前回归断言 |
| --- | --- | --- |
| 范围内需票报销单，无金额，人工结单 | 状态为 `no_action`，但金额异常仍开放，OA 段阻断、NCC 段待办 | 活动原因、阻断和待办清空，原始异常可查。去掉人工决定后恢复金额阻断 |
| 报销单 100 分，有效凭证分摊 60 + 41 或 null + 1 分 | 异常中心报超占，P4 缺少分摊列表，三栏仍计入自动处理中 | 两边都报 `oa_voucher_over_alloc`。60 + 40、100 + 0 分及开票流程不报超占 |
| 两单各 50 分，共用一张缺抵扣额的 100 分发票，轮流人工结单 | 异常可能挂在已结单上，详情会从全局原因表重新取回阻断 | 仍需办理的一单保留该票，终态单详情无阻断，两单都结单后只留审计记录 |

另核对了新增终态、未知状态、历史人工处置及月结下钻。月结仍按配置和单据业务月筛选，历史已审核月只提示。超占没有新增月结拦截项。旧清单按原因项计数、月结网格按单去重的差别保留，若要统一计量单位需另行确认。
