-- 2026-12-20 阶段 3：项目维护 / 合同档案（一账套一条档案 + 历史版本）
--
-- 金额一律整数分；税率 / 比例存万分比（13% = 1300，80% = 8000）。
-- 合同总金额（价税合计）是主值；三行分项（设备 13% / 建安 9% / 其他 6%）价税分离，保存时校验 Σ价税合计 = 合同总金额。
-- 派生值（不含税合计 / 税额合计 / 节点金额 / 保证金金额 / 总日历天数）查询时由 rules/projectProfile.js 计算，不落库；
-- 仅 contract_incl_cents 存主值用于校验与看板取数。
-- *_manual = 1 表示该行税额/金额/天数由用户手改，不再自动重算（只在提示里比对差异）。
CREATE TABLE IF NOT EXISTS v3_project_profile (
  book               TEXT PRIMARY KEY,          -- books.json#books[].key
  version            INTEGER NOT NULL DEFAULT 1,
  -- A 基本信息
  project_name       TEXT, project_short TEXT, project_code TEXT,
  contract_no        TEXT, contract_name TEXT, contract_type TEXT,
  owner_unit         TEXT, owner_tax_no TEXT, contractor TEXT, location TEXT, pm_name TEXT,
  sign_date          TEXT, tax_method TEXT DEFAULT 'general', status TEXT DEFAULT 'building',
  -- B 合同金额（分 / 万分比）
  contract_incl_cents INTEGER NOT NULL DEFAULT 0,
  equip_excl_cents   INTEGER DEFAULT 0, equip_rate_bp INTEGER DEFAULT 1300, equip_tax_cents INTEGER DEFAULT 0, equip_manual INTEGER DEFAULT 0,
  build_excl_cents   INTEGER DEFAULT 0, build_rate_bp INTEGER DEFAULT 900,  build_tax_cents INTEGER DEFAULT 0, build_manual INTEGER DEFAULT 0,
  other_excl_cents   INTEGER DEFAULT 0, other_rate_bp INTEGER DEFAULT 600,  other_tax_cents INTEGER DEFAULT 0, other_manual INTEGER DEFAULT 0,
  safety_incl_cents  INTEGER DEFAULT 0, safety_excl_cents INTEGER DEFAULT 0, safety_manual INTEGER DEFAULT 0,
  safety_paid_cents  INTEGER DEFAULT 0, safety_used_cents INTEGER DEFAULT 0, safety_auto_at TEXT,
  -- C 工期
  plan_start         TEXT, plan_end TEXT, duration_days INTEGER, duration_manual INTEGER DEFAULT 0,
  actual_start       TEXT, actual_end TEXT, duration_note TEXT,
  -- D 付款条款
  payment_nodes_json TEXT,                       -- [{name,pctBp,cond,amountCents,manual}]
  progress_pay_bp    INTEGER,                    -- 进度款支付比例（万分比）
  prepay_recover     TEXT, prepay_recover_note TEXT,
  retention_bp       INTEGER, retention_cents INTEGER, retention_manual INTEGER DEFAULT 0,
  defect_months      INTEGER, retention_release TEXT,
  -- E 保证金
  migrant_bp         INTEGER, migrant_cents INTEGER, migrant_manual INTEGER DEFAULT 0,
  migrant_mode       TEXT, migrant_note TEXT,
  perf_bp            INTEGER, perf_cents INTEGER, perf_manual INTEGER DEFAULT 0,
  perf_form          TEXT, perf_refund_note TEXT,
  -- F 其他
  target_cost_cents  INTEGER,                    -- 选填；财务目前不掌握
  note               TEXT,
  updated_by         TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS v3_project_profile_history (
  book           TEXT NOT NULL,
  version        INTEGER NOT NULL,
  snapshot_json  TEXT NOT NULL,                  -- 该版本完整档案（字段同 v3_project_profile，不含 version）
  changed_fields TEXT,                           -- JSON 数组：本次改动的字段 key
  changed_by     TEXT,
  changed_at     TEXT NOT NULL,
  PRIMARY KEY (book, version)
);
