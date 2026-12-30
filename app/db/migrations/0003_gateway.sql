-- P5 外部写网关：outbox 扩展列 + 节流表 + 批次表（只建 v3_ 对象）
ALTER TABLE v3_external_write ADD COLUMN object_lock TEXT;
ALTER TABLE v3_external_write ADD COLUMN parent_id INTEGER;
ALTER TABLE v3_external_write ADD COLUMN step_no INTEGER;
ALTER TABLE v3_external_write ADD COLUMN compensation_of INTEGER;
ALTER TABLE v3_external_write ADD COLUMN batch_id INTEGER;
ALTER TABLE v3_external_write ADD COLUMN item_key TEXT;
ALTER TABLE v3_external_write ADD COLUMN holder TEXT;
ALTER TABLE v3_external_write ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE v3_external_write ADD COLUMN snapshot_json TEXT;
ALTER TABLE v3_external_write ADD COLUMN advice_json TEXT;
ALTER TABLE v3_external_write ADD COLUMN local_status TEXT;
ALTER TABLE v3_external_write ADD COLUMN local_error TEXT;
ALTER TABLE v3_external_write ADD COLUMN sent_at TEXT;
-- 同一业务对象（如同一张凭证草稿、同一条转账候选）同一时刻只允许一条 live 在途/已成功
CREATE UNIQUE INDEX IF NOT EXISTS v3_ux_external_write_object ON v3_external_write(target, object_lock) WHERE mode = 'live' AND object_lock IS NOT NULL AND status IN ('pending','writing','write_unknown','verified');
CREATE INDEX IF NOT EXISTS v3_ix_external_write_status ON v3_external_write(status, mode);
CREATE INDEX IF NOT EXISTS v3_ix_external_write_parent ON v3_external_write(parent_id);
CREATE INDEX IF NOT EXISTS v3_ix_external_write_batch ON v3_external_write(batch_id, item_key);
-- 跨进程节流：同一外部系统上一次真正发出写请求的时间（毫秒）
CREATE TABLE IF NOT EXISTS v3_write_throttle (
  target TEXT PRIMARY KEY,
  last_at INTEGER NOT NULL,
  holder TEXT
);
-- 3.0 自己的写批次（转账通知 / 备用金补足 / 报销汇总）；明细即 outbox 行（batch_id + item_key）
CREATE TABLE IF NOT EXISTS v3_write_batch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  item_count INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  request_hash TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
