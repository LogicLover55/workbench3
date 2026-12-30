# workbench3（3.0 原生）

- 端口 8888；生产库 `../data/live.db`（`config/app.json#db`），测试夹具 `db/test.db`
- 外部写已启用（`config/app.json#externalWrite`）；新增写接口须在 `backend/actions` 或 `gateway` 登记，否则 403
- 容差 0；金额整数分；缺源数据一律阻断
- 3.0 原生实现（无 legacy 移植层）：
  - 规则层：`backend/domain/rules/`（纯函数，口径全部来自 `config/`，缺配置抛错）
  - 查询层：`backend/app/queries/`（`services/` 业务服务、`repositories/` 仓储、`read-models/` 读模型、`support/` 只读支持层）
  - OA 抓取：`backend/fetchers/oa/`（原生 CDP + 守卫写，数据落 `app/data/oa/`）
  - 本地写：`backend/localwrite/`（独立写连接 + 审计；只读查询连接与写连接分离）
- 测试：`bin\node.exe --disable-warning=ExperimentalWarning --test "tests/**/*.test.js"`（1713 项）
- 启动：`bin\start-clean.cmd`（保活任务 `WorkbenchV3` 每分钟检查 8888）
- 原生化改造记录见 `..\docs\3.0原生化改造路线图.md`；各阶段实施说明见 `..\docs\P*_实施说明_*.md` 与 `reports/`
- 前端：浏览器打开 http://127.0.0.1:8888/ （Vue 3 无构建，`frontend/`；本地 `frontend/vendor/vue.esm-browser.prod.js`；主题变量 `frontend/src/theme/mockup.css`）
- 只读聚合接口 `/api/v3/*`（`backend/api/p4/`）+ 静态服务/token 注入（`backend/web/p4.js`）
