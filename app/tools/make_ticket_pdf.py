# -*- coding: utf-8 -*-
"""
未认证台账票面 PDF（一票一页，纸张 240×140mm，顺序 = 台账/勾选行序）

3.0 vendor 说明（2026-12-02，本地写入·组3）：
  等价移植自 legacy/v2_workbench2/tools/make_ticket_pdf.py，逐段逻辑未改（裁剪算法、纸张计算、
  PDF/图片铺页方式全部照抄）。唯一的结构性改动是数据库与配置路径不再硬编码指向 2.1 自己的
  ROOT（workbench2/db/wb21.db），而是通过 --db / --config / --cache 三个参数由调用方（Node 侧
  backend/localwrite/invoices_misc.js#printTickets）显式传入——调用方已经按 WB3_DB 环境变量/
  cfg.app.db 解析出当前应该用哪个库（生产 live.db 或测试 db/test.db），脚本自己不应该重新猜。
  --cache 默认落在本脚本 ROOT（app/）下的 tmp/tickets，3.0 目前还没有预热缓存，命中失败时
  会按 invoice_file.file_path 读原始文件（OA 附件/易税下载件，路径是同机磁盘绝对路径，
  2.1、3.0 两边共享同一份磁盘数据，不需要再拷一份）。

用法：
  python tools/make_ticket_pdf.py --db=<sqlite文件路径> [--ids=发票号,发票号,...] [--book=账簿key]
      [--out=输出pdf路径] [--paper=240x140] [--force=1]
      [--config=config/rules/deduction.json 路径，默认 ROOT/config/rules/deduction.json]
      [--cache=票面缓存目录，默认 ROOT/tmp/tickets]
"""
import os, sys, json, sqlite3
import fitz
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # app/
MM = lambda mm: mm / 25.4 * 72


def arg(name, default):
    for a in sys.argv[1:]:
        if a.startswith(f'--{name}='):
            return a.split('=', 1)[1]
    return default


PAPER = arg('paper', '240x140')
PW, PH = [MM(float(x)) for x in PAPER.split('x')]
OUT = arg('out', os.path.join(ROOT, 'tmp', 'print_tickets', 'tickets.pdf'))
CACHE = arg('cache', os.path.join(ROOT, 'tmp', 'tickets'))
CONFIG = arg('config', os.path.join(ROOT, 'config', 'rules', 'deduction.json'))
DB = arg('db', '')
if not DB:
    print(json.dumps({'error': '缺少 --db=<sqlite文件路径>（3.0 vendor 版不再硬编码数据库路径）'}))
    sys.exit(2)

db = sqlite3.connect(DB)
types = json.load(open(CONFIG, encoding='utf-8'))['deductibleTypes']
ph = ','.join('?' * len(types))
rows = db.execute(f"""
SELECT i.id, i.invoice_no,
  (SELECT f.file_path FROM invoice_file f WHERE f.invoice_id=i.id LIMIT 1) local
FROM invoice i
WHERE i.invoice_type IN ({ph}) AND IFNULL(i.tax_cents,0) > 0
  AND IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no),'05') NOT IN ('20','25')
  AND EXISTS (SELECT 1 FROM invoice_voucher_relation r WHERE r.invoice_id=i.id)
ORDER BY i.invoice_date, i.id""", types).fetchall()


def _is_garbage(page, rect):
    """判断某一段是否为转换残留的垃圾串（纯 ASCII 长串，如 localhost:63342/... 校验码）"""
    try:
        t = page.get_text('text', clip=rect).strip()
    except Exception:
        return False
    if len(t) < 40:
        return False
    cn = sum(1 for ch in t if '\u4e00' <= ch <= '\u9fff')
    return cn / len(t) < 0.10


IDS = arg('ids', '')
if IDS:
    order = [x.strip() for x in IDS.split(',') if x.strip()]
    pos = {n: i for i, n in enumerate(order)}
    rows = sorted([r for r in rows if r[1] in pos], key=lambda r: pos[r[1]])
    if not rows:
        print(json.dumps({'error': '没有匹配的票号', 'ok': 0, 'fail': []}))
        sys.exit(2)


def main_band(page, gap_ratio=0.028, dpi=60):
    """返回票面裁剪矩形：合并所有含中文/图形的内容段，剔除纯 ASCII 垃圾串段"""
    pix = page.getpixmap(dpi=dpi, colorspace=fitz.csGRAY) if hasattr(page, 'getpixmap') else page.get_pixmap(dpi=dpi, colorspace=fitz.csGRAY)
    a = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width)
    mask = a < 245
    if not mask.any():
        return page.rect
    rows_has = mask.any(axis=1)
    gap = max(3, int(pix.height * gap_ratio))
    bands, start, last = [], None, None
    for y, has in enumerate(rows_has):
        if has:
            if start is None:
                start = y
            last = y
        elif start is not None and y - last > gap:
            bands.append((start, last)); start = None
    if start is not None:
        bands.append((start, last))
    if not bands:
        return page.rect

    sx, sy = page.rect.width / pix.width, page.rect.height / pix.height
    keep = []
    for y0, y1 in bands:
        rect = fitz.Rect(0, y0 * sy, page.rect.width, (y1 + 1) * sy)
        if _is_garbage(page, rect):
            continue
        keep.append((y0, y1))
    if not keep:
        keep = bands

    y0 = min(b[0] for b in keep)
    y1 = max(b[1] for b in keep)
    sub = mask[y0:y1 + 1]
    xs = np.where(sub.any(axis=0))[0]
    if not len(xs):
        return page.rect
    x0, x1 = int(xs.min()), int(xs.max())
    pad = 3.0
    r = fitz.Rect(x0 * sx - pad, y0 * sy - pad, (x1 + 1) * sx + pad, (y1 + 1) * sy + pad)
    return r & page.rect


def resolve_local(local):
    """invoice_file.file_path 实际存的是**相对路径**（data\\raw\\upload\\121\\xxx.pdf），
    不是头注释原先假设的绝对路径。3.0 自己没有 upload 目录，原件在 2.1 侧，所以按顺序
    在几个根下试：app/ → FinanceWorkbench/ → legacy/v2_workbench2/ → 同级 workbench2/。
    2026-12-07 P4 修：原实现只 `os.path.exists(local)`，相对路径一律判不存在，结果每页
    都是空白页（PDF 只有 934 字节）。"""
    if not local:
        return None
    p = local.replace('\\', os.sep)
    if os.path.isabs(p):
        return p if os.path.exists(p) else None
    parent = os.path.dirname(ROOT)
    for base in (ROOT, parent,
                 os.path.join(parent, 'legacy', 'v2_workbench2'),
                 os.path.join(os.path.dirname(parent), 'workbench2')):
        q = os.path.join(base, p)
        if os.path.exists(q):
            return q
    return None


def find_file(no, local):
    import glob
    hits = glob.glob(os.path.join(CACHE, no + '.*'))
    hits = [h for h in hits if os.path.getsize(h) > 800]
    if hits:
        return hits[0]
    return resolve_local(local)


out = fitz.open()
ok, fail = 0, []
for idx, (iid, no, local) in enumerate(rows, start=1):
    fp = find_file(no, local)
    page = out.new_page(width=PW, height=PH)
    if not fp:
        fail.append(no); continue
    try:
        if fp.lower().endswith('.pdf'):
            src = fitz.open(fp)
            # 一票多页（发票续页）全部输出：票序不变，票内按页序连续
            for pno in range(len(src)):
                sp = src[pno]
                clip = main_band(sp)
                s = min(PW / clip.width, PH / clip.height) * 0.995
                w, h = clip.width * s, clip.height * s
                target = fitz.Rect((PW - w) / 2, (PH - h) / 2, (PW + w) / 2, (PH + h) / 2)
                pg = page if pno == 0 else out.new_page(width=PW, height=PH)
                pg.show_pdf_page(target, src, pno, clip=clip)
            src.close()
        else:
            img = fitz.open(fp)
            r = img[0].rect
            img.close()
            s = min(PW / r.width, PH / r.height)
            w, h = r.width * s, r.height * s
            target = fitz.Rect((PW - w) / 2, (PH - h) / 2, (PW + w) / 2, (PH + h) / 2)
            page.insert_image(target, filename=fp)
        ok += 1
    except Exception as e:
        fail.append(f'{no}({e})')
    if idx % 40 == 0:
        print('已处理', idx, flush=True)

out.set_metadata({'title': '未认证进项票票面', 'producer': 'workbench3 make_ticket_pdf.py (vendored)'})
os.makedirs(os.path.dirname(OUT) or '.', exist_ok=True)
tmp = OUT if arg('force', '') == '1' or not os.path.exists(OUT) else OUT.replace('.pdf', '_new.pdf')
try:
    out.save(tmp, garbage=3, deflate=True)
except Exception:
    tmp = OUT.replace('.pdf', '_new.pdf')
    out.save(tmp, garbage=3, deflate=True)

result = {
    'outPath': tmp,
    'sizeBytes': os.path.getsize(tmp),
    'pageCount': len(out),
    'requested': len(rows),
    'ok': ok,
    'failCount': len(fail),
    'fail': fail[:20],
}
print('RESULT_JSON=' + json.dumps(result, ensure_ascii=False))
