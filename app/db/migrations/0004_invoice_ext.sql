-- P6 簇A同步：补 invoice.passenger / invoice.tax_rate（源自 2.1 0019/0020 迁移）。
-- 迁移守卫（repo/db.js#checkV3Only）只允许创建/修改 v3_ 前缀对象，不能对非 v3_ 的
-- invoice 基表做 ALTER TABLE ADD COLUMN；因此改为新建 v3_invoice_ext 扩展表，
-- 按 invoice_id 关联存这两列，再重建 v3_invoice 视图把它们左连接进来——
-- 这样 legacy 只读移植层（invoiceQuery.js 等）里现成的 `i.passenger`／`i.tax_rate`
-- 字面 SQL 不需要任何改动，透明生效，是比直接改 legacy 代码更贴合现有架构的方式。
-- 注：ON 子句不用别名，直写 v3_invoice_ext.invoice_id —— 迁移守卫用正则识别
-- CREATE/ALTER/DROP 对象名与 ON 目标，若写成别名（如 "... x ON x.col=..."）
-- 会被误判为非 v3_ 对象（捕获到别名 x）导致迁移直接报错中止。
CREATE TABLE IF NOT EXISTS v3_invoice_ext (
  invoice_id INTEGER PRIMARY KEY,
  passenger TEXT,
  tax_rate INTEGER
);

DROP VIEW IF EXISTS v3_invoice;
CREATE VIEW v3_invoice AS
  SELECT i.*, v3_invoice_ext.passenger AS passenger, v3_invoice_ext.tax_rate AS tax_rate
  FROM invoice i LEFT JOIN v3_invoice_ext ON v3_invoice_ext.invoice_id = i.id;
