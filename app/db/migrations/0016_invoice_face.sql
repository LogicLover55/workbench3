-- 2026-12-10：发票票面文件地址镜像（v3_invoice_face）
--
-- 背景：invoice 的 passenger（乘车人）只能从票面取（铁路电子客票/航空行程单的
--   seller_name 为空，乘车人只印在票面），2.1 是 tools/extract_passenger.py 一次性
--   从票面 PDF 提的；3.0 从来没有票面地址，passenger 只能靠一次性从 2.1 抄（41 条），
--   之后新抓进来的铁路票永远补不上。
--
-- 而票面地址在易税接口里现成就有：POST /invoice/detailQuery/goodsList 的分页行带
--   orgPath（原件 PDF/JPG，OSS 公网可直下、无需 token）/ filePath（缩略图）/ ofdPath。
--   yishui_invdetail.mjs 此前把这三个字段裁掉了，只留票面要素。
--
-- 做法：本表按 invoice_id 存票面地址与提取结果，由两处写：
--   ① 每日同步（backend/localwrite/invoice_ext.js）—— 本次抓到的票顺手记 face_url（只填空）；
--   ② tools/face_passenger.py —— 从 face_url 下载 PDF、fitz 提文本、取乘车人写
--      v3_invoice_ext.passenger，并把 extract_status 回写本表（done / no_text / image / failed）。
--   passenger 仍落在 v3_invoice_ext（v3_invoice 视图已左连），本表只做地址与提取留痕，
--   这样"票面能不能提出来"是可查的，不会像以前那样静默失败。
CREATE TABLE IF NOT EXISTS v3_invoice_face (
  invoice_id      INTEGER PRIMARY KEY,
  face_url        TEXT,                -- 易税 orgPath 原件地址（PDF/JPG），OSS 公网可直下
  face_kind       TEXT,                -- pdf / jpg / ofd / unknown（按扩展名判定）
  thumb_url       TEXT,                -- 易税 filePath 缩略图（JPG）
  source          TEXT,                -- 来源：yishui_invdetail / yishui_goodslist
  downloaded_at   TEXT,                -- 本地缓存文件就位时间（data/face_cache/）
  extract_status  TEXT,                -- done / no_text / image / no_url / failed
  extract_note    TEXT,                -- 失败原因或提取到的原文片段（便于人工核）
  fetched_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS v3_invoice_face_status ON v3_invoice_face(extract_status);
