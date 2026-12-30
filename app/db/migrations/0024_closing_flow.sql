-- 2026-12-22 月结办理（工作台全流程驱动：手工结转草稿 → 确认写 NCC → 自定义转账 → 终验 → 完成月结锁）
--   v3_closing_period：每账簿+期间一行；stage=open/completed，locked=1 时后端拒绝一切月结写动作；
--     plan_json 存首次生成手工草稿时的取数快照（含方案行/金额/余额 pulled_at），后续按此核对，不重算；
--   v3_closing_step：记录手工/转账/验收各步完成结果与凭证号；detail_json 存遗留调平差异等备注（用户要求数据库备注）。
CREATE TABLE IF NOT EXISTS v3_closing_period (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  book              TEXT NOT NULL,
  period            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open',
  locked            INTEGER NOT NULL DEFAULT 0,
  plan_json         TEXT,
  plan_at           TEXT,
  plan_snapshot_json TEXT,
  last_refresh_at   TEXT,
  completed_at      TEXT,
  completed_by      TEXT,
  unlocked_at       TEXT,
  unlock_reason     TEXT,
  note              TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (book, period)
);

CREATE TABLE IF NOT EXISTS v3_closing_step (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  book         TEXT NOT NULL,
  period       TEXT NOT NULL,
  step_key     TEXT NOT NULL,
  status       TEXT NOT NULL,
  draft_id     INTEGER,
  voucher_no   INTEGER,
  amount_cents INTEGER,
  note         TEXT,
  detail_json  TEXT,
  applied_by   TEXT,
  applied_at   TEXT,
  updated_at   TEXT NOT NULL,
  UNIQUE (book, period, step_key)
);

CREATE INDEX IF NOT EXISTS v3_closing_step_book_period ON v3_closing_step(book, period);
