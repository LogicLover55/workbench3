-- P3 读模型视图（2026-11-26）：3.0 全部读查询只经 v3_ 视图，不直接读 2.1 基础表。
-- 凭证类统一过滤 vanished_at IS NULL（NCC 已删除的凭证不参与任何候选 / 闭环 / 开票 / 详情查询）。
-- 只建 v3_ 视图，不改 2.1 任何表（迁移守卫 checkV3Only 校验）；视图不写数据。

-- ---------- 凭证（vanished 过滤） ----------
CREATE VIEW IF NOT EXISTS v3_ncc_voucher_active AS
  SELECT * FROM ncc_voucher WHERE vanished_at IS NULL;

CREATE VIEW IF NOT EXISTS v3_ncc_voucher_line_active AS
  SELECT * FROM ncc_voucher_line
   WHERE voucher_id IN (SELECT id FROM ncc_voucher WHERE vanished_at IS NULL);

CREATE VIEW IF NOT EXISTS v3_oa_voucher_relation_active AS
  SELECT * FROM oa_voucher_relation
   WHERE voucher_id IN (SELECT id FROM ncc_voucher WHERE vanished_at IS NULL);

CREATE VIEW IF NOT EXISTS v3_invoice_voucher_relation_active AS
  SELECT * FROM invoice_voucher_relation
   WHERE voucher_id IN (SELECT id FROM ncc_voucher WHERE vanished_at IS NULL);

CREATE VIEW IF NOT EXISTS v3_voucher_bind_active AS
  SELECT * FROM voucher_bind
   WHERE (voucher_id IS NULL OR voucher_id IN (SELECT id FROM ncc_voucher WHERE vanished_at IS NULL))
     AND (pk_voucher IS NULL OR pk_voucher NOT IN
          (SELECT pk_voucher FROM ncc_voucher WHERE vanished_at IS NOT NULL AND pk_voucher IS NOT NULL));

-- ---------- 单据 / 发票 / 易税 ----------
CREATE VIEW IF NOT EXISTS v3_oa_document AS SELECT * FROM oa_document;
CREATE VIEW IF NOT EXISTS v3_oa_document_field AS SELECT * FROM oa_document_field;
CREATE VIEW IF NOT EXISTS v3_oa_attachment AS SELECT * FROM oa_attachment;
CREATE VIEW IF NOT EXISTS v3_oa_invoice_relation AS SELECT * FROM oa_invoice_relation;
CREATE VIEW IF NOT EXISTS v3_oa_status_history AS SELECT * FROM oa_status_history;
CREATE VIEW IF NOT EXISTS v3_oa_pending_decision AS SELECT * FROM oa_pending_decision;
CREATE VIEW IF NOT EXISTS v3_invoice AS SELECT * FROM invoice;
CREATE VIEW IF NOT EXISTS v3_invoice_file AS SELECT * FROM invoice_file;
CREATE VIEW IF NOT EXISTS v3_invoice_handover AS SELECT * FROM invoice_handover;
CREATE VIEW IF NOT EXISTS v3_deduction_check AS SELECT * FROM deduction_check;
CREATE VIEW IF NOT EXISTS v3_yishui_invoice AS SELECT * FROM yishui_invoice;
CREATE VIEW IF NOT EXISTS v3_yishui_invoice_line AS SELECT * FROM yishui_invoice_line;
CREATE VIEW IF NOT EXISTS v3_yishui_sales_line AS SELECT * FROM yishui_sales_line;
CREATE VIEW IF NOT EXISTS v3_yishui_cost_line AS SELECT * FROM yishui_cost_line;
CREATE VIEW IF NOT EXISTS v3_yishui_cost_subject AS SELECT * FROM yishui_cost_subject;

-- ---------- NCC 账簿 / 余额 / 参照 / 草稿 ----------
CREATE VIEW IF NOT EXISTS v3_ncc_book AS SELECT * FROM ncc_book;
CREATE VIEW IF NOT EXISTS v3_ncc_ref AS SELECT * FROM ncc_ref;
CREATE VIEW IF NOT EXISTS v3_ncc_balance AS SELECT * FROM ncc_balance;
CREATE VIEW IF NOT EXISTS v3_ncc_balance_aux AS SELECT * FROM ncc_balance_aux;
CREATE VIEW IF NOT EXISTS v3_ncc_voucher_history AS SELECT * FROM ncc_voucher_history;
CREATE VIEW IF NOT EXISTS v3_voucher_draft AS SELECT * FROM voucher_draft;

-- ---------- 人工决策 / 异常 / 日志 / 任务 ----------
CREATE VIEW IF NOT EXISTS v3_manual_decision AS SELECT * FROM manual_decision;
CREATE VIEW IF NOT EXISTS v3_exception_item AS SELECT * FROM exception_item;
CREATE VIEW IF NOT EXISTS v3_operation_log AS SELECT * FROM operation_log;
CREATE VIEW IF NOT EXISTS v3_rule_execution_log AS SELECT * FROM rule_execution_log;
CREATE VIEW IF NOT EXISTS v3_writeback_log AS SELECT * FROM writeback_log;
CREATE VIEW IF NOT EXISTS v3_fetch_run AS SELECT * FROM fetch_run;
CREATE VIEW IF NOT EXISTS v3_raw_source_record AS SELECT * FROM raw_source_record;
CREATE VIEW IF NOT EXISTS v3_job_def AS SELECT * FROM job_def;
CREATE VIEW IF NOT EXISTS v3_job_run AS SELECT * FROM job_run;
CREATE VIEW IF NOT EXISTS v3_v21_schema_migration AS SELECT * FROM schema_migration;

-- ---------- 月结 / 转账 / 备用金 ----------
CREATE VIEW IF NOT EXISTS v3_closing_check_state AS SELECT * FROM closing_check_state;
CREATE VIEW IF NOT EXISTS v3_closing_run AS SELECT * FROM closing_run;
CREATE VIEW IF NOT EXISTS v3_transfer_batch AS SELECT * FROM transfer_batch;
CREATE VIEW IF NOT EXISTS v3_transfer_batch_item AS SELECT * FROM transfer_batch_item;
CREATE VIEW IF NOT EXISTS v3_reserve_batch AS SELECT * FROM reserve_batch;
CREATE VIEW IF NOT EXISTS v3_reserve_batch_item AS SELECT * FROM reserve_batch_item;
