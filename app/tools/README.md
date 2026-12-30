# app/tools/ —— 一次性脚本与手工工具集

> 2026-12-09 整理。**本目录不是运行时依赖**：后端/前端代码只在注释里提到这里的脚本名，
> 唯一的真实依赖见下方「A 类」。手工工具在需要时手动 `bin\node.exe tools\xxx.js` 运行。

---

## A 类：仍在被引用，**不能改名 / 不能移动**（8 个）

| 脚本 | 谁在用 | 用途 |
|---|---|---|
| `p3_samples.js` | `tests/api/get.test.js` 直接 require | 测试样例数据 |
| `p6_make_test_db.js` | `tests/api/_h.js` 错误提示 + 测试前置 | 从生产库 `VACUUM INTO` 一份测试库 |
| `p4s_i18n_scan.js` | `tests/frontend/_i18n.js` 共用纯函数 | 前端中文文本扫描 |
| `backfill_oa_amount.js` | 测试注释 + 手工补数 | 补 OA 单据金额（`amount_cents` 为空的历史单） |
| `pdf_text_probe.js` | `tests/rules/tax_prepay_pdf.test.js` 引用 | 完税证明 PDF 文本提取手工验证 |
| `fetch_oa_myflow.js` | `legacy/fetchers/oa.js` 注释 + 手工抓取 | OA 已办列表抓取（CDP 借会话） |
| `oa_summary_start.js` | 手工发起汇总单 | 报销汇总单批量发起 |
| `shell-bridge.js` | 当前 0 引用（保留观察） | 早期 shell 桥接 |

---

## B 类：阶段验证脚本（P1–P6，**只读参考，勿在运行时调用**）

按业务阶段命名，用于当年那次迁移/对比的现场验证：

| 前缀 | 数量 | 含义 |
|---|---|---|
| `p1_*` | 2 | P1 决策应用与冒烟 |
| `p2_*` | 2 | P2 口径对比（`p2_compare.js` 608 行，3.0 对比基线） |
| `p3_*` | 11 | P3 只读移植验证、数据快照、迁移 |
| `p4_*` / `p4r_*` / `p4s_*` / `p4t_*` | 21 | P4 页面/①②③④ 系列探针 |
| `p5_*` | 7 | P5 发票上传链路 dry-run 与对比 |
| `p6_*` | 30 | P6 网关/迁移/幂等验收（含 `p6_ncc_test1/2/3`） |
| `p05_*` | 6 | P0.5 路径重写与隔离测试 |

> 这批的共同特征：只读生产库或只打 dry-run，输出给人看。
> **它们已经不是任何流程的一部分**，但保留了当时"为什么这么改"的证据。

---

## C 类：单次排障探针（用完即可弃，`diag_*` / `*_probe*`）

```
diag_t0.js  diag_t0_v3.js  diag_t0c.js  diag_title_noyuan.js
p6_f150_token*.js  p6_probe_invoice.js  p4r_probe*.js  p4s_probe.js  p4t_probe*.js
```

命名即自白：`probe2` / `probe3` / `test2` / `test3` 说明当时还在试。**不建议复用**，需要新的排障请新写并带上日期。

---

## 使用约定

1. **不要在 `backend/`、`frontend/` 里 require `tools/` 下的脚本**（A 类由 tests 反向引用，是既有事实，不是规范）。
2. 手工跑前先确认目标库：`WB3_DB=db/test.db` 才跑测试库，**不要对着 `live.db` 跑写操作**。
3. 含外部系统操作（OA/NCC/易税）的脚本必须走 `bin\start-clean.cmd` 起的干净环境，
   Agent 会话沙箱里 spawnSync 会全 exit 5。
4. 新增一次性脚本请加日期前缀，例如 `20261209_xxx.js`，便于日后判断时效。
