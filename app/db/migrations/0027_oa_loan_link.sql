-- 2026-12-27：借款发起台账关联 OA 单据
-- 背景（用户裁决 3①）：借款凭单只暂存 OA 草稿箱，OA 提交后经日常同步进入 oa_document（带 doc_no / fd_id）。
--   按 fd_id 把 v3_oa_loan 与 oa_document 关联起来：回填 oa_doc_no（OA 编号）与 oa_id（关联单据），
--   页面「OA 编号」列可直接看到编号/单据主键；关联后不再重复回填（COALESCE 保留已有值）。
ALTER TABLE v3_oa_loan ADD COLUMN oa_id INTEGER;
ALTER TABLE v3_oa_loan ADD COLUMN linked_at TEXT;
