# -*- coding: utf-8 -*-
"""
票面乘车人回填（v3_invoice_ext.passenger）—— 2026-12-10

为什么单独用 Python：铁路电子客票 PDF 用的是 Identity-H 字体、ToUnicode 只映射了极少数
码位（实测 CMap 仅 1 项 U+FFE5），纯 Node 解不出中文；PyMuPDF(fitz) 能直接从字体反向
取出文本层。Node 侧无等价能力，所以这一列必须借 Python 跑。

流程（每张票）：
  易税票面地址(v3_invoice_face.face_url) → 下载到 data/face_cache/ → fitz 提文本
  → 按 2.1 tools/extract_passenger.py 的规则取姓名 → 写 v3_invoice_ext.passenger
  → 回写 v3_invoice_face.extract_status / downloaded_at / extract_note

铁律：
  ① 只填空。v3_invoice_ext.passenger 已有值一律不动（人工补的、之前提过的）。
  ② 只处理「销方为空」的票（铁路电子客票 / 航空行程单 / 其他抵扣凭证），
     普通票的销方名称本来就有，不需要乘车人。
  ③ 提不出就记 no_text / image，不猜、不落空串。JPG 票面（无文本层）标 image，留人工核。

用法：
  python tools/face_passenger.py                    # 干跑：只列候选与地址，不下载不写库
  python tools/face_passenger.py --apply            # 下载 + 提取 + 写库
  python tools/face_passenger.py --apply --limit=20 # 限 20 张（收尾链用）
  python tools/face_passenger.py --apply --no=123,456
"""
import argparse
import io
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request

sys.stdout.reconfigure(encoding='utf-8')

APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_DB = os.path.join(APP, '..', 'data', 'live.db')
CACHE = os.path.join(APP, 'data', 'face_cache')
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) face_passenger/1.0'

# 身份证掩码行（4127262000****0975 / 410***********001X）
ID_MASK_RE = re.compile(r'^\d{6,}\*+[\dXx]{3,4}$')
# 兜底：姓名与证件号同行
INLINE_RE = re.compile(r'([\u4e00-\u9fff]{2,4})\s+\d{6}\*+[\dXx]{4}')
# 站点/席别类词，避免把「北京西站」「二等座」当成姓名
NOT_NAME_SUFFIX = ('站', '座', '票', '号', '元', '公司', '局', '章', '税', '日期', '名称', '代码')


def pick_person(text):
    """从票面文本取乘车人姓名（照抄 2.1 tools/extract_passenger.py 的规则，顺序不变）"""
    lines = [l.strip() for l in text.split('\n') if l.strip()]
    for i, l in enumerate(lines):
        if ID_MASK_RE.match(l):
            for j in range(i + 1, min(i + 3, len(lines))):
                c = lines[j].strip()
                if 2 <= len(c) <= 4 and all('\u4e00' <= ch <= '\u9fff' for ch in c) \
                        and not c.endswith(NOT_NAME_SUFFIX):
                    return c, 'id-next-line'
            break
    m = INLINE_RE.search(text.replace('\n', ' '))
    if m and not m.group(1).endswith(NOT_NAME_SUFFIX):
        return m.group(1), 'inline'
    return None, None


def download(url, dest, retries=2):
    last = None
    for i in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            with urllib.request.urlopen(req, timeout=40) as r:
                data = r.read()
            if len(data) < 800:
                raise RuntimeError('文件过小（%d 字节）' % len(data))
            with open(dest, 'wb') as f:
                f.write(data)
            return len(data)
        except Exception as e:      # noqa: BLE001 网络异常统一重试
            last = e
            if i < retries:
                time.sleep(1.5 * (i + 1))
    raise RuntimeError(str(last)[:180])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--apply', action='store_true')
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--no', default='')
    ap.add_argument('--db', default=os.environ.get('WB3_DB') or DEFAULT_DB)
    ap.add_argument('--skip-download', action='store_true', help='只用缓存文件，不联网')
    ap.add_argument('--retry-failed', action='store_true', help='连之前判成 no_text/image 的票一起重试')
    a = ap.parse_args()

    db = sqlite3.connect(a.db, timeout=20)
    db.execute('PRAGMA busy_timeout=20000')
    db.row_factory = sqlite3.Row

    # T0 形式发票是自制的，本来就没有销方/乘车人（277 张，地址是 OA 附件或占位图），
    # 一律排除，否则会往 passenger 里塞垃圾。
    where = ["IFNULL(TRIM(f.face_url),'') <> ''",
             "f.face_url NOT LIKE '%abc.jpg%'",
             "i.invoice_type <> 'T0'",
             "IFNULL(TRIM(e.passenger),'') = ''",
             "(IFNULL(TRIM(i.seller_name),'') IN ('','空'))"]
    # 已判过「无文本层 / 图片票」的不再每天重试（除非 --retry-failed），
    # 避免同一张非客运票在收尾链里被反复下载解析。
    if not a.retry_failed:
        where.append("IFNULL(f.extract_status,'') NOT IN ('no_text','image')")
    args = []
    if a.no:
        nos = [x.strip() for x in a.no.split(',') if x.strip()]
        where.append('i.invoice_no IN (%s)' % ','.join('?' * len(nos)))
        args.extend(nos)
    sql = """SELECT i.id, i.invoice_no, i.invoice_type, i.seller_name, f.face_url, f.face_kind
             FROM invoice i
             JOIN v3_invoice_face f ON f.invoice_id = i.id
             LEFT JOIN v3_invoice_ext e ON e.invoice_id = i.id
             WHERE %s ORDER BY i.id""" % ' AND '.join(where)
    if a.limit > 0:
        sql += ' LIMIT ?'
        args.append(a.limit)
    rows = db.execute(sql, args).fetchall()

    out = {'version': 'face-passenger-v1', 'apply': a.apply, 'candidates': len(rows),
           'done': 0, 'no_text': 0, 'image': 0, 'failed': 0, 'no_download': 0, 'items': []}

    if not a.apply:
        out['sample'] = [{'no': r['invoice_no'], 'url': r['face_url'][:110]} for r in rows[:5]]
        print(json.dumps(out, ensure_ascii=False))
        db.close()
        return 0

    try:
        import fitz  # PyMuPDF
    except Exception as e:          # noqa: BLE001
        out['error'] = 'PyMuPDF(fitz) 不可用：%s' % e
        print(json.dumps(out, ensure_ascii=False))
        db.close()
        return 2

    os.makedirs(CACHE, exist_ok=True)
    now = time.strftime('%Y-%m-%d %H:%M:%S')

    for r in rows:
        no = str(r['invoice_no'])
        url = str(r['face_url'])
        kind = (r['face_kind'] or '').lower()
        if not kind or kind == 'unknown':
            kind = 'pdf' if url.lower().split('?')[0].endswith('.pdf') else 'jpg'
        # 票号可能带冒号等 Windows 非法字符（实测有 ':ID0002' 这种脏票号），
        # 缓存文件名必须 sanitize，否则 open() 直接 [Errno 22]。
        safe_no = re.sub(r'[\\/:*?"<>|]', '_', no)
        dest = os.path.join(CACHE, safe_no + '.' + ('pdf' if kind == 'pdf' else 'jpg'))

        status, note = None, None
        if kind != 'pdf':
            # JPG 票面无文本层，fitz 提不出中文，标 image 留人工（2.1 也是人工 OVERRIDES）
            status, note = 'image', '票面是图片（%s），无文本层，需人工核票面' % (kind or '未知')
        else:
            if not (os.path.exists(dest) and os.path.getsize(dest) > 800):
                if a.skip_download:
                    out['no_download'] += 1
                    out['items'].append({'no': no, 'result': 'no-cache'})
                    continue
                try:
                    download(url, dest)
                    db.execute('UPDATE v3_invoice_face SET downloaded_at=? WHERE invoice_id=?', (now, r['id']))
                    db.commit()
                except Exception as e:   # noqa: BLE001
                    out['failed'] += 1
                    note = '下载失败：%s' % str(e)[:150]
                    db.execute("UPDATE v3_invoice_face SET extract_status='failed', extract_note=? WHERE invoice_id=?",
                               (note, r['id']))
                    db.commit()
                    out['items'].append({'no': no, 'result': 'download-failed', 'reason': note})
                    continue
            try:
                doc = fitz.open(dest)
                text = '\n'.join(p.get_text() for p in doc)
                doc.close()
            except Exception as e:       # noqa: BLE001
                out['failed'] += 1
                note = 'PDF 解析失败：%s' % str(e)[:150]
                db.execute("UPDATE v3_invoice_face SET extract_status='failed', extract_note=? WHERE invoice_id=?",
                           (note, r['id']))
                db.commit()
                out['items'].append({'no': no, 'result': 'parse-failed', 'reason': note})
                continue

            if not text.strip():
                status, note = 'no_text', 'PDF 无文本层（可能是扫描件），需人工核票面'
            else:
                person, how = pick_person(text)
                if person:
                    db.execute("""INSERT INTO v3_invoice_ext (invoice_id, passenger, tax_rate)
                                  VALUES (?,?,NULL)
                                  ON CONFLICT(invoice_id) DO UPDATE SET passenger=excluded.passenger
                                  WHERE IFNULL(TRIM(v3_invoice_ext.passenger),'')=''""",
                               (r['id'], person))
                    status, note = 'done', '%s（%s）' % (person, how)
                    out['done'] += 1
                    out['items'].append({'no': no, 'result': 'done', 'passenger': person, 'how': how})
                else:
                    status, note = 'no_text', '文本层里找不到身份证掩码/姓名行：%s' % text.replace('\n', ' ')[:120]
                    out['no_text'] += 1
                    out['items'].append({'no': no, 'result': 'no-name'})

        if status == 'image':
            out['image'] += 1
        db.execute('UPDATE v3_invoice_face SET extract_status=?, extract_note=? WHERE invoice_id=?',
                   (status, note, r['id']))
        db.commit()

    db.close()
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
