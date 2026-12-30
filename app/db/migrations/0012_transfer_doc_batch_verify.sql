-- 2026-12-07 P3：待发转账批次明细的「OA 草稿核对」结果
--
-- 背景：前端把「已发起」判成 item.status='ok'，而 ok 只是 fill.js 的页面内自检回执，
-- 不等于 OA 真的存下了草稿——用户在 OA 里把草稿删掉，3.0 不知道，那一行就永远勾不回来。
-- 做法与委托付款 v3_entrust_draft 同一套：回读 OA「我发起的」列表，按 fdId 精确比对。
--
-- verify_status 取值：
--   ok        草稿箱里有，且标题里的金额与收款单位都对得上
--   mismatch  草稿箱里有这条 fdId，但金额/收款单位对不上（需人工看）
--   missing   草稿箱里没有 → 视为未真正暂存，前端回收为可重新勾选
--   NULL      还没核对过（保守按「已发起」处理，不放开重复发起）
ALTER TABLE v3_transfer_doc_batch_item ADD COLUMN verify_status TEXT;
ALTER TABLE v3_transfer_doc_batch_item ADD COLUMN verify_title TEXT;
ALTER TABLE v3_transfer_doc_batch_item ADD COLUMN verify_at TEXT;
