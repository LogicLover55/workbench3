-- 3.0 外部写网关的 outbox（P1 建表，P5 实现投递）
CREATE TABLE IF NOT EXISTS v3_external_write (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL CHECK (target IN ('ncc','yishui','oa')),
  action TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('dry-run','live')),
  status TEXT NOT NULL CHECK (status IN ('rejected','dry-run','pending','writing','write_unknown','verified','failed','compensated')),
  reason TEXT,
  response_json TEXT,
  verify_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS v3_ux_external_write_live ON v3_external_write(target, request_hash) WHERE mode = 'live' AND status IN ('pending','writing','write_unknown','verified');
CREATE TABLE IF NOT EXISTS v3_write_lease (
  target TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
