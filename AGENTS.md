# AGENTS.md — 财务工作台 3.0 开发约束（任何账号 / 会话进仓库先读）

本仓库的规则、口径**不靠记忆和口头约定**，靠仓库里的配置 + 校验 + 测试 + 提交钩子强制。
换账号、换人、换 AI 会话，只要走同一条提交链路，就会撞到同一套检查。

## 一、架构地图（口径唯一来源）

| 位置 | 职责 | 约束 |
|---|---|---|
| `app/config/rules/*.json` | 所有规则/口径参数（清单、正则、关键词、阈值、科目码、状态分组） | 新文件必须在 `app/config/rules-manifest.json` 登记 |
| `app/backend/domain/rules/*.js` | 规则算法（纯函数，口径由调用方注入 `cfg.rules`） | 无 IO、不 require 配置、不写死人名/公司名/科目码/状态码/阈值 |
| `app/backend/app/configValidators/` | 启动期不变量（用户裁决，违背即启动失败） | 按域放 `core/invoice/finance/voucher/oa`，由 `registry.js` 保序调用 |
| `app/backend/app/config.js` | 只读文件、按 `RULE_FILES` 组装并校验、冻结 | 新增配置记得加 `RULE_FILES` + manifest |
| `app/frontend/src/lib/steps.js` | 「需处理」统一守卫 `needOfRow` / `doneStatuses` | 状态分组只读 `/api/meta/labels#status`（group=done），不写死状态码 |
| `app/tools/` | 检查/审计/生成器（`check_rules`、`audit_caliber_conflicts`、`gen_rules_doc`、`install_hooks`） | 检查工具本身可读配置，不受纯函数约束 |
| `app/docs/规则总表.md` | 自动生成的规则总表 | 改配置后跑 `rules:doc` 重新生成 |

## 二、增补规则/口径的标准动作（五步，缺一不可）

1. **先分类**：参数/清单/正则/关键词 → 写进 `app/config/rules/xxx.json`；算法/流程 → 写进 `app/backend/domain/rules/xxx.js` 纯函数。
2. **登记清单**：在 `app/config/rules-manifest.json` 增加条目：`key / file / title / domain / loader / note / tests`。
   - `note` 必填（写清口径与裁决，含日期/用户原话更好）；
   - `tests` 必填（写回归测试文件路径）；**新增规则不得加入 `testExempt`**（那是清单化前存量豁免）。
3. **加不变量**：如果这条口径是用户裁决、不允许被后续改动推翻，在 `app/backend/app/configValidators/` 对应域加 `req(...)`，并在 `app/tests/rules/config.test.js` 加一条 `bad(...)` 反例。
4. **加回归测试**：在 `app/tests/fixes/`（业务裁决）或 `app/tests/rules/`（规则行为）新增/补充测试，用真实单据号或最小输入断言输入→输出。
   涉及状态/金额/终态/阻断标记时，额外跑 `npm run audit:caliber`（口径冲突审计）。
5. **跑检查并更新文档**：
   ```bash
   cd app
   npm run rules:doc      # 重新生成 docs/规则总表.md
   npm run check:rules    # 守卫测试 + 生产库冲突审计
   npm test               # 全量回归（必须全绿）
   ```

## 三、明确禁止

- 在业务代码（`backend/` 非 `domain/rules`、`frontend/src`）写死：人名、公司名、税号、账簿 key、状态码集合、中文关键词清单、含中文候选词的正则、科目码列表。
- 用 `if (docNo === '...')` / `if (key === '...')` 打补丁式特例；特例必须进配置（如 `oa-amount.json#kinds`）并在校验器里显式约束。
- 发现一个问题改一个：改口径前先查同类（`audit:caliber` + 全量测试），统一守卫优先于逐条补丁。
- 为了让测试变绿而放宽/删除 `hardcode_guard_allow.json` 或 `testExempt`（两者只能缩小）。
- 改完配置不重新生成 `docs/规则总表.md`（`manifest.test.js` 会红）。

## 四、提交闸门（每个账号/克隆执行一次）

```bash
node app/tools/install_hooks.js     # 设置 core.hooksPath=.githooks
```
之后每次 `git commit` 自动运行 `tools/check_rules.js --staged`：
- 跑 5 个守卫测试（manifest / purity / config / hardcode_guard / 冲突审计）；
- 对生产库只读跑口径冲突审计；
- 扫描暂存新增行：写死受控词、硬编码状态码、中文清单/正则 → 直接拦截提交。
- 确属个案的单个新增行，可在行尾加 `// hardcode-guard: allow <原因>`（评审可见，不允许整文件随手豁免）。

## 五、常用命令

```bash
cd app
npm run check:rules    # 规则闸门（不含全量测试，快）
npm run check:all      # 规则闸门 + 全量测试
npm run audit:caliber  # 生产库口径冲突审计（只读，默认 config/app.json#db）
npm run rules:doc      # 生成 docs/规则总表.md
npm run hooks:install  # 安装提交前钩子
npm test               # 全量测试
```

## 六、口径冲突的统一守卫（2026-12-23 起）

- 已终结状态 = `config/rules/status.json#states` 中 `group: "done"`（当前 closed / not_applicable / no_action）；免票免流程 = `exemptStates`。
- 后端：`domain/rules/status.js#doneStates/exemptStates` → `workbench.live`、`p4/aggregates`、`p4/readModel` 共用；
- 前端：`steps.js#doneStatuses/isTerminalStatus/needOfRow`，列表「处理」列与「仅看阻断」只走它；
- 已终结单据不得再挂任何原因/阻断标记；未终结的金额阻断单必须挂 `oa_amount_unsourced`（审计规则 A/C）。
