# 上传后的队列、自愈巡检与 OA 分页

## 本次修复了什么

在 app 目录执行 `node --test tests/rules/uploadQueue.test.js tests/rules/selfHeal.test.js tests/fetchers/done.test.js "tests/integration/*.test.js"`。测试使用内存替身模拟网关、附件抓取、浏览器和快照写入。另用内存 SQLite 验证[候选查询](../tests/integration/collectCandidates.test.js)和[旧表升级](../tests/integration/jobRun.test.js)，不访问真实业务库或外部系统。

| 重现条件 | 原行为 | 修改后 |
| --- | --- | --- |
| 同号有多个项目、源行或本地票面 | 可能按候选顺序把其他项目的记录回写，未登记的项目也能进入直通路径 | [自动采集](../backend/localwrite/collect_auto.js)先核对本地票面、关联范围与目标账簿，再核对远端票号、项目和源行。归属冲突、未知状态或多义时不自动采集。没有关联的唯一票面仍可用已登记的明确目标 |
| 网关返回 `idempotent: true`，但状态是 `blocked` | 在途、写入结果未知均记作采集成功 | [自动采集](../backend/localwrite/collect_auto.js)只在提交结果为 `verified` 或 `noop` 时回写 |
| 同一轮两个项目，A 抛错，B 有重复票号 | 队列已清空，B 整组没执行 | [flush](../backend/localwrite/post_upload_auto.js#L102-L115) 隔离批次异常，B 去重后执行一次 |
| 执行中持续追加批次，达到等待轮次上限 | 队列没空却返回成功 | [drain](../backend/localwrite/post_upload_auto.js#L85-L99) 返回 `drained: false`，可继续等待 |
| 票已入队，[抓取](../backend/localwrite/oa_attach_grab.js#L330-L359) 在写状态或审计时抛错 | 没拿到上传数量就跳过等待 | [收尾链](../backend/localwrite/post_sync.js#L103-L129) 仍等队列并分别保留抓取与批次异常 |
| [历史票面同号多行](../backend/app/queries/repositories/invoiceRepo.js#L82-L88) | 多行入选时重复查询，仅一行入选时复查可能得到负数修复量 | [巡检](../backend/localwrite/self_heal.js#L38-L78) 按有效票号取前 N 个，按实际明细复核。保留[源行 ID 与含项目的组合键](../backend/localwrite/syncDaily.js#L484-L533)，同号不同项目或票种的明细仍逐行处理 |
| 部分来源成功，当日没有收尾记录 | 仅 NCC 成功也会补跑，只有易税成功也会多跑 OA | [巡检](../backend/localwrite/self_heal.js)根据实际来源恢复，只有 NCC 成功时跳过。已有失败收尾或来源详情缺失时沿用原逻辑 |

`drained` 只表示队列是否排空。`errorGroups` 统计上次等待后抛错或返回非空 `errors` 的批次，未逐票确认业务结果。此次没有增加自动重试，也没有改变 `job_run` 的状态约束。

## 仍需解决的中断窗口

1. **事务已提交，进程还没来得及入队。** [单据上传](../backend/localwrite/invoice_upload.js#L298-L322) 和[无单据凭证上传](../backend/localwrite/invoice_upload.js#L432-L447) 都在本地事务结束后才调用 `kick`。重启也会清空内存队列。[全库候选](../backend/localwrite/collect_auto.js#L70-L79) 要求关联范围内的 OA 单据，[缺明细巡检](../backend/localwrite/self_heal.js#L38-L54) 只处理已采集、抵扣额为空且符合票种条件的票。无 OA 关联且尚未采集的票可能两边都捡不到。
2. **同日有多轮同步。** [收尾巡检](../backend/localwrite/self_heal.js#L149-L169) 看见当天任一成功记录就跳过，即使最后一轮失败。需要补跑时先查后调 `run(null)`，绕过了 [submit 的事务占位](../backend/localwrite/post_sync.js#L304-L326)。用假查询返回当天同步成功且无收尾记录，并发调用两次 `tailHealth`，两次都进入了模拟执行器。这说明有重复执行风险，不代表发生了两次外部写入。
3. **调度器重启。** [cleanupOrphans](../backend/worker/scheduler.js#L407-L441) 会把所有运行中记录改为失败，[独立收尾子进程](../backend/localwrite/post_sync.js#L343-L353) 却可能还活着。此处为静态审查，公开版缺少 `bin/job-runner.js`，未执行真实调度。

## 建议按顺序落地

1. 先把收尾记录关联到触发它的同步批次。让手动、定时和[每日自愈](../backend/worker/jobs.js#L555-L561) 使用同一事务抢占入口。补跑前核对该批次的最后结果，保留原来的来源范围。只在确认租约过期后接管，按持有者和版本条件更新，避免旧进程覆盖新结果。
2. 在保存本地发票关系的同一事务登记待办，按发票 ID、目标项目和部门、步骤、输入版本去重。不同目标先核对归属。事务提交后再由工作进程执行网络操作，记录尝试次数、下次时间、最后错误和外部写入编号。进程重启从未完成步骤继续，避免重新上传附件。
3. 继续用[现有网关](../backend/gateway/index.js#L9-L13)管理外部写入。待办表记录下一步，`job_run` 记录批次，[outbox](../backend/gateway/store.js#L9-L15) 记录外部请求。遇到在途请求等待原结果，`write_unknown` 先回读确认，已核实成功但本地回写中断时只补本地步骤。

验收可用临时内存 SQLite 和假网关，分别模拟提交后立即中断、两个执行器同时领取、外部已成功但本地未完成、同日先成功后失败。逐项核对任务可恢复、同一时刻只有一个持有者、外部未重发、只补失败批次。

## OA 分页与任务状态复核

- **区分两个抓取入口。** [每日同步](../backend/localwrite/syncDaily.js#L1303-L1336) 调用的 `tools/fetch_oa_myflow.js` 未随公开版提供，无法确认线上增量翻页逻辑。建议分别记录首屏刷新时间、最近完整扫描水位。逐页验证成功、快照合并且事务提交后再推进水位，首屏刷新不推进完整扫描水位。
- **转账候选的已办清单。** 以 100、100、1 条合成记录并发翻页，原版在第二页返回登录页或空响应时仍报告成功，得到 100 条。第二页重复第一页时得到 101 条，[缩水守卫](../backend/fetchers/oa/store.js#L92-L115) 对上次 201 条、本次 101 条不会报警。现在 [fetchDone](../backend/fetchers/oa/done.js#L76-L181) 会拒绝 HTTP 失败、登录页、无响应、夹带空表的错误页、标记行缺少 `fdId` 或解析不全、整页重复（含短页），以及短页后同批仍有新单据的结果，并报告问题页码。[刷新流程](../backend/localwrite/candidates.js#L266-L271) 保留旧快照，停止重算。
- **边界与限制。** 满页后仅接受独立空表或仅含该表的简单 HTML 页面作为空末页。若有表头，列数应覆盖文档状态列。跨页少量重叠仍按 `fdId` 去重。默认第 40 页仍满时额外检查第 41 页，有记录就拒绝覆盖。显式 `maxPages` 仍可截取。尚未核实真实 OA 空表模板，无法识别的模板会保留旧快照。若短页在并发批次末尾，或上游数据在翻页间变动，仅靠页长与去重无法确认是否漏单，仍需服务端总数或稳定游标。
- **部分同步成功。** [分类](../backend/worker/syncOutcome.js#L53-L76) 和[每日任务](../backend/worker/jobs.js#L85-L103) 生成 `partial`，正常写入后[当日不再自动补跑](../backend/worker/scheduler.js#L131-L144)。旧表 CHECK 若拒绝该状态，[调度器](../backend/worker/scheduler.js#L266-L302) 会尝试改记 `failed`，可能触发重复同步。[手动重试](../backend/worker/jobRetry.js#L52-L82) 的子进程回调没有捕获写入失败，建议单独验证此路径。
- **旧表升级。** [migrate](../backend/repo/db.js) 会执行 `ensureJobRunStatuses`。原版重建时只恢复了默认索引，合成的额外索引和触发器消失。现在会在同一事务中恢复显式索引、触发器、视图和自增序列。遇到未登记列、外键或隐式唯一索引时停止，避免静默丢失。内存测试验证了两次升级、历史行、`partial`、`blocked` 及异常回滚。仍须先在私有副本检查表结构、额外 CHECK 约束和依赖视图。[迁移命令](../tools/p3_migrate.js#L14-L20) 只允许 `test.db`。另一个[历史回填工具](../tools/backfill_face_url_from_21.js#L43-L55) 在检查写入开关前已调用迁移，不宜用它验证生产状态。
