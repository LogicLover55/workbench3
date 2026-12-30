-- 与单据或凭证挂票同一事务落库。这里只记处理进度，不存附件、令牌或远端响应。
CREATE TABLE IF NOT EXISTS v3_upload_task (
  id INTEGER PRIMARY KEY,
  invoice_id INTEGER NOT NULL,
  inv_no TEXT NOT NULL,
  book TEXT NOT NULL,
  pro_id TEXT NOT NULL,
  dept_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('collect','details','parties','deduction','recalc')),
  state TEXT NOT NULL CHECK (state IN ('ready','running','review','done')),
  attempt INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  owner TEXT,
  lease_until INTEGER,
  note TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(invoice_id, inv_no)
);
CREATE INDEX IF NOT EXISTS v3_upload_task_ready ON v3_upload_task(state, available_at);
CREATE INDEX IF NOT EXISTS v3_upload_task_pending ON v3_upload_task(inv_no) WHERE state<>'done';
