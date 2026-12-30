-- 2026-12-06：待判单据行级处置写入（P10 §2.3 第二层）
-- 迁移守卫只允许 v3_ 前缀对象。
--
-- 设计要点：
--   1. 行级判定，不是整单——同一张单据（docKey）下不同行可能分别判给不同板块/忽略/待发转账。
--   2. 用 (doc_key, row_index) 做唯一键；row_index 对应 transferDocs.js build() 输出的
--      doc.rows 数组下标（稳定——同一次 refresh 内数组顺序由源数据决定，不会跳号）。
--   3. 判定动作：board（归板块，带 board_key）/ transfer（归待发转账）/ ignore（忽略）/
--      undo（撤销——删行或插入一条 undo 记录，这里选择"重新插入覆盖"更简单，不留撤销链）。
--   4. 判定是追加式历史表（不是覆盖式单行状态表）：同一 (doc_key,row_index) 多次判定时，
--      只有最新一条生效，但历史记录保留审计轨迹，不物理删除旧记录。

CREATE TABLE IF NOT EXISTS v3_transfer_doc_decision (
  id          INTEGER PRIMARY KEY,
  doc_key     TEXT    NOT NULL,       -- 对应 transferDocs.js 的 doc.docKey（如 F:SBFL202610001 / C:c1）
  row_index   INTEGER NOT NULL,       -- 对应 doc.rows 数组下标
  row_name    TEXT,                   -- 判定时的行名（留痕，方便审计核对，不参与业务判断）
  action      TEXT    NOT NULL,       -- board / transfer / ignore
  board_key   TEXT,                   -- action=board 时必填，归入哪个板块
  note        TEXT,                   -- 人工备注（选填）
  operator    TEXT    NOT NULL DEFAULT 'web',
  decided_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS v3_transfer_doc_decision_key ON v3_transfer_doc_decision(doc_key, row_index, decided_at);
