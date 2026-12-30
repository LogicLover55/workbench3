# 上传任务恢复、同步收尾和 OA 分页

## 验证方法

在 app 目录用 Node.js 24 运行以下命令。回归使用合成行、内存 SQLite、模拟网关和模拟子进程，未接触真实 OA、NCC 或易税。

```sh
node --test tests/rules/uploadQueue.test.js tests/rules/selfHeal.test.js tests/fetchers/done.test.js "tests/integration/*.test.js"
```

## 上传任务如何恢复

1. [单据上传和凭证挂票](../backend/localwrite/invoice_upload.js)在保存关联的同一事务登记[待办](../db/migrations/0029_post_upload.sql)。业务关系回滚时待办一并回滚。任务以本地发票 ID 和票号去重，保存账簿、项目和部门。重复上传不会重启已完成的任务。目标变动进入核对。
2. 提交后由 [wake](../backend/localwrite/post_upload_auto.js) 异步启动。[收尾和每日自愈](../backend/localwrite/self_heal.js)每次最多恢复 20 项。普通 OA 或易税收尾也会处理，自愈触发的嵌套收尾不重复领取。若业务进程在提交后、启动前退出，无 OA 关联的凭证挂票也能继续。
3. [执行器](../backend/localwrite/upload_tasks.js)用短事务领取，事务外访问网关。每步核对当前票号、关联单据范围、未删除凭证及账簿映射。按采集、明细、抵扣、重算、补购销方逐步保存进度。购销方缺失不妨碍前面的抵扣和重算。重复查询或更新时只补仍为空的列。
4. 每步租约 15 分钟。已失去租约的执行者不能推进或结算。入池未完成、只读失败或本地重算失败，首次和第二次分别至少等待 1 分钟和 2 分钟，在后续巡检重试。第三次失败转为 `review`。采集、抵扣若在执行中失联或网关结果不明，直接转为 `review`。全库自动采集与抵扣排除未完成任务。既有[外部写网关](../backend/gateway/index.js)继续负责节流、幂等和结果回读。
5. 项目或票面不唯一、同号不同项目、源行归属变化时拒绝猜测。易税明细仅接收精确票号和目标项目。[旧行认领](config-review.md)补回唯一来源 ID。抵扣额只取网关确认的回读值。购销方查询忽略模糊票号和多解。

### 上线与排查

先在私有副本验证有序迁移 0029。公开版 [p3_migrate](../tools/p3_migrate.js) 只允许 `app/db/test.db`。未迁移的库保留旧队列，上传结果返回 `durable: false` 并提示中断风险。已有队列和历史未登记的上传不会自动导入。上传前的附件读取、OCR、源端入池和本地挂票不属于同一事务，不能承诺跨系统只执行一次。

`drained` 表示本进程队列已排空，`errorGroups` 表示处理出错或未完成的批次数。一个项目抛错不再跳过后面的项目。即使附件抓取在入队后抛错，收尾仍会等待。巡检的 `remaining` 包含 `review`。可在副本上只读核对步骤和原因。

```sql
SELECT id, invoice_id, book, step, state, attempt, note,
       datetime(updated_at / 1000, 'unixepoch', 'localtime') AS last_update
FROM v3_upload_task WHERE state <> 'done' ORDER BY updated_at, id;
```

`review` 需要先按本地票面、网关 outbox 和源端回读确认归属与实际结果。没有证据时不得清空任务再发请求。已核实的外部操作通过原业务流程补本地记录，自动恢复不会重放未知外部写入。目前没有批量解除核对的入口。

[上传回归](../tests/integration/uploadTasks.test.js)覆盖事务回滚、进程未唤醒、并发抢占、租约超时、重试上限、待核对任务不进入全库扫描、购销方不覆盖人工值和凭证挂票的完整模拟链路。

## 收尾如何避免重复执行

- [定时和手动同步](../backend/worker/jobRetry.js)通过子进程环境变量传递每日同步编号。普通网页请求不能指定该编号。前台、后台和巡检都用 [reserve](../backend/localwrite/post_sync.js) 在同一写事务中检查资格并占位，执行前登记执行者。调度器重启保留独立收尾任务。超时后仍能确认进程存活时不接管。
- 巡检只考虑当天最近一轮成功或部分成功的每日同步。只恢复缺失或确认没有开始执行的收尾，并取原有范围与已成功来源的交集。仅 NCC 成功不跑收尾，仅易税成功不抓 OA 附件。已执行但结果不明、旧记录缺少批次或来源不明时提示核对。[回归](../tests/integration/tailRecovery.test.js)覆盖同日多批次、并发自愈及调度器重启。
- [手动及调度结果](../tests/integration/jobResult.test.js)共用一次结算。超长详情保留有效 JSON 及成功来源。只有确认命中旧版四态 CHECK 时才用 `skipped` 兼容存储，详情保留 `actualStatus`、`migrationRequired` 和提示，避免将部分成功误记为失败。正式升级仍应执行迁移。
- [旧表升级](../backend/repo/db.js)在同一事务恢复显式索引、触发器、视图和自增序列。遇到未登记列、外键或隐式唯一索引时停止。[内存测试](../tests/integration/jobRun.test.js)验证了两次升级、历史行、`partial`、`blocked` 及异常回滚。私有副本仍需检查额外 CHECK 和依赖视图。

## OA 分页与增量

[每日同步](../backend/localwrite/syncDaily.js)按来源和抓取类型互斥。首屏刷新只更新本地快照。[扫描时间](../backend/localwrite/oa_checkpoint.js)取最近一次成功的全量或滚动扫描开始时间，向前留两天。全量兜底默认 7 天，沿用 `WB3_OA_FULL_DAYS`。文件更新、合并与校验通过，单据事务提交且抓取记录成功后才能推进。旧版无记录、快照内容不匹配、批次失败或结果不明时回退全量。

快照未刷新、缺少标识、同一清单重复流程或增量丢失原流程时中止本次入库。同一流程可以同时出现在我创建和我审批的清单中。[回归](../tests/integration/oaCheckpoint.test.js)验证首屏和扫描时间分离、过期兜底、回滚及快照异常。

公开版没有 `tools/fetch_oa_myflow.js` 和 `bin/job-runner.js`。上述保护覆盖公开的调用方，无法验证私有脚本内部翻页、合并前已被去重的重复页或源端未返回的流程。核对真实漏单仍需要稳定游标、来源总数或独立全量对账。

- **转账候选的已办清单。** 以 100、100、1 条合成记录并发翻页，原版在第二页返回登录页或空响应时仍报告成功，得到 100 条。第二页重复第一页时得到 101 条，[缩水守卫](../backend/fetchers/oa/store.js) 对上次 201 条、本次 101 条不会报警。现在 [fetchDone](../backend/fetchers/oa/done.js) 会拒绝 HTTP 失败、登录页、无响应、夹带空表的错误页、标记行缺少 `fdId` 或解析不全、整页重复（含短页），以及短页后同批仍有新单据的结果，并报告问题页码。[刷新流程](../backend/localwrite/candidates.js) 保留旧快照，停止重算。
- **边界与限制。** 满页后仅接受独立空表或仅含该表的简单 HTML 页面作为空末页。若有表头，列数应覆盖文档状态列。跨页少量重叠仍按 `fdId` 去重。默认第 40 页仍满时额外检查第 41 页，有记录就拒绝覆盖。显式 `maxPages` 仍可截取。尚未核实真实 OA 空表模板，无法识别的模板会保留旧快照。若短页在并发批次末尾，或上游数据在翻页间变动，仅靠页长与去重无法确认是否漏单，仍需服务端总数或稳定游标。
