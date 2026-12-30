-- 2026-12-09：异常闭环来源可辨识（auto 规则自动 / human 人工处置）
--
-- 背景：501 条异常里 461 条已闭环，但闭环质量无法区分——
--   auto 类：条件重算后自动关闭；human 类：人工拍板后手工关闭。
--   混在一起就无法回答「这套系统自己解决了多少、人介入了多少」。
--
-- 约束：迁移校验器（backend/repo/db.js#checkV3Only）只允许操作 v3_ 前缀对象，
-- 因此不动 exception_item 基表，只在 v3_exception_item 视图上加派生列。
-- 视图为 SELECT * 展开式，加列后原有列顺序与值完全不变，新列追加在末尾 —— 向后兼容。
--
-- 派生规则（按文案枚举，不用模糊匹配，避免误判）：
--   status = 'ignored'                                    → human
--   resolution_note LIKE 'auto:%'                          → auto  （3.0 sync.js#RESOLVE_NOTE）
--   resolution_note LIKE '自动关闭：条件已消除%'              → auto  （2.1 遗留文案，语义相同）
--   resolution_note LIKE '易税本次已返回该票，自动关闭%'       → auto  （syncDaily 遗留文案）
--   其余 resolved                                         → human
--   非 resolved（open 等）                                 → NULL
--
-- 实测分布：auto 241 / human 220 / NULL(open) 40 = 501
DROP VIEW IF EXISTS v3_exception_item;
CREATE VIEW v3_exception_item AS
SELECT e.*,
  CASE
    WHEN e.status = 'ignored' THEN 'human'
    WHEN e.status = 'resolved' AND (
         e.resolution_note LIKE 'auto:%'
      OR e.resolution_note LIKE '自动关闭：条件已消除%'
      OR e.resolution_note LIKE '易税本次已返回该票，自动关闭%'
    ) THEN 'auto'
    WHEN e.status = 'resolved' THEN 'human'
    ELSE NULL
  END AS resolved_by
FROM exception_item e;
