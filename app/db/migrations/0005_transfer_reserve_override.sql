-- 本地写组1（转账/备用金候选管理）：transfer.override / transfer.manual / reserve.override 专用表。
--
-- 背景：2.1 这三个写操作原本落 JSON 文件（workbench2/data/transfer_overrides.json /
-- transfer_manual.json / reserve_overrides.json），3.0 的只读移植层把 2.1 的 ROOT 虚拟根映射到
-- 只读快照目录 data/v21_snapshot（backend/app/queries/legacy/_shim/paths.js），那份快照是只读的
-- （_shim/fs.js 对所有写操作一律 ReadOnlyViolation），不能也不应该在那上面写——快照是"某一时刻读
-- 到的 2.1 状态"的留痕，不是 3.0 自己的权威数据源。
--
-- 按 _core.js 顶部注释定的范式（"本模块只改 3.0 自己的 SQLite 业务表"），这三个写操作改落 3.0
-- 自己的 v3_ 表（迁移守卫 repo/db.js#checkV3Only 只允许新建 v3_ 前缀对象）。这是本次任务在"文件
-- 边界"之外新增的一处技术决策，不是口径分歧，记录依据：
--   ① 不写只读快照目录（违反只读移植层的约定，且该目录会被下次快照刷新整体覆盖，不是可靠落点）
--   ② 不能用 JSON 文件代替（_core.js 范式 + 任务书"只改 SQLite 业务表，不连外部系统"的措辞）
--   ③ 新建表必须 v3_ 前缀（db.js 迁移守卫的硬限制）
-- 这三张表目前只被 backend/localwrite/transfer.js / reserve.js 写入和读取（供预览 before/after），
-- 还没有接回 GET /api/transfer/candidates、GET /api/reserve/candidates 的展示合并——那两个查询函数
-- （app/queries/index.js#transferCandidates / reserveCandidates）在本次任务的文件边界之外，是否/如何
-- 合并显示留给后续任务或用户裁决（见实现报告"发现的新口径疑点"）。

CREATE TABLE IF NOT EXISTS v3_transfer_override (
  candidate_id TEXT PRIMARY KEY,
  month        TEXT,              -- 1-12（字符串，去掉"月"字后存）
  summary      TEXT,
  status       TEXT,              -- issued | pending | skip；NULL 等同未覆盖
  doc_no       TEXT,               -- status='issued' 时人工确认的单据号
  note         TEXT,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v3_transfer_manual (
  id            TEXT PRIMARY KEY,   -- 形如 MANUAL|<sourceType>|<ts>，与 2.1 addManual 格式一致
  source_type   TEXT NOT NULL,
  source_doc    TEXT,
  source_unit   TEXT,
  source_create TEXT,
  period        TEXT,
  project_label TEXT NOT NULL,
  kind          TEXT,
  amount_cents  INTEGER NOT NULL,
  base_cents    INTEGER NOT NULL,
  tax_cents     INTEGER NOT NULL DEFAULT 0,
  formula       TEXT,
  summary       TEXT NOT NULL,
  deposit_month INTEGER NOT NULL,
  detail_json   TEXT,
  created_at    TEXT NOT NULL
);

-- 候选（凭证）级覆盖用 doc_no=''；单据级覆盖（忽略某张挂在该凭证下的单据）用实际 doc_no。
CREATE TABLE IF NOT EXISTS v3_reserve_override (
  candidate_id TEXT NOT NULL,
  doc_no       TEXT NOT NULL DEFAULT '',
  status       TEXT,              -- skip | issued（pending 等同删除该行）
  note         TEXT,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (candidate_id, doc_no)
);
