-- 2026-12-06：单据化凭证生成（P10 §2.4 延续）——docKey+rowIndex → voucher_draft 的映射。
-- 迁移守卫只允许 v3_ 前缀对象。
--
-- 设计要点：
--   1. 真正的凭证数据仍然写进既有的 voucher_draft 表（2.1 留下来的业务表，3.0 独立写连接
--      共用），这张新表只是「单据化体系」自己的索引——knowing "这一行已经生成过凭证了"，
--      用于前端展示状态 + 防止同一行被重复生成（和 v3_transfer_doc_batch 的
--      UNIQUE(doc_key,row_index,amount_cents) 同一个思路，这里按 (doc_key,row_index) 去重，
--      不带金额——同一行只应该有一张有效凭证，金额变了也不该生成第二张）。
--   2. 追加式历史表不是必须——凭证生成是一次性动作，这里用覆盖式（REPLACE INTO）即可，
--      和待发转账判定表（追加式历史）不同性质：判定会反复改主意，凭证生成成功就是成功了。

CREATE TABLE IF NOT EXISTS v3_transfer_doc_voucher (
  doc_key      TEXT    NOT NULL,
  row_index    INTEGER NOT NULL,
  draft_id     INTEGER NOT NULL,     -- voucher_draft.id
  draft_no     TEXT    NOT NULL,     -- voucher_draft.draft_no（展示用，不用再 JOIN）
  board_key    TEXT,
  amount_cents INTEGER NOT NULL,
  generated_at TEXT    NOT NULL,
  operator     TEXT    NOT NULL DEFAULT 'web',
  PRIMARY KEY (doc_key, row_index)
);
