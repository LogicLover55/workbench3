# -*- coding: utf-8 -*-
"""
工资结算汇总单 PDF → 按项目行拆分（OCR + 坐标分列）

背景：这类 PDF 是扫描件（pdfplumber 字符数 = 0），只能 OCR。
做法：先认表头（应得金额 / 实发金额 / 人数 的 x 坐标），再按 x 把每个数字归到最近的列，
      按 y 聚成行，最后输出「单位名称 / 人数 / 应得 / 实发 / 明细列」。

用法：
  python tools/ocr_payroll.py <pdf> [--json]
输出：JSON 行数组（stdout）或可读表格
"""
import sys, json, re
from pathlib import Path
import fitz
from rapidocr_onnxruntime import RapidOCR

NUM = re.compile(r'^-?[\d,]+(\.\d+)?$')


def to_num(s):
    t = str(s).replace(',', '').replace('，', '').replace(' ', '')
    if not NUM.match(t):
        return None
    try:
        return float(t)
    except ValueError:
        return None


def ocr_lines(pdf_path, dpi=200, max_pages=99):
    doc = fitz.open(pdf_path)
    engine = RapidOCR()
    all_lines = []   # [{page, y, items:[(x, text)]}]
    for pno in range(min(len(doc), max_pages)):
        pix = doc[pno].get_pixmap(dpi=dpi)
        img = Path(pdf_path).parent / f"__ocr_{Path(pdf_path).stem}_p{pno}.png"
        pix.save(img)
        res, _ = engine(str(img))
        try:
            img.unlink()
        except OSError:
            pass
        if not res:
            continue
        boxes = []
        for box, text, score in res:
            xs = [p[0] for p in box]
            ys = [p[1] for p in box]
            boxes.append({"x0": min(xs), "x1": max(xs), "yc": sum(ys) / 4, "h": max(ys) - min(ys), "t": text.strip()})
        boxes.sort(key=lambda b: b["yc"])
        if not boxes:
            continue
        h = sorted(b["h"] for b in boxes)[len(boxes) // 2] or 12
        rows, cur, cy = [], [], None
        for b in boxes:
            if cy is None or abs(b["yc"] - cy) <= h * 0.7:
                cur.append(b)
                cy = b["yc"] if cy is None else (cy + b["yc"]) / 2
            else:
                rows.append(cur)
                cur = [b]
                cy = b["yc"]
        if cur:
            rows.append(cur)
        for r in rows:
            r.sort(key=lambda b: b["x0"])
            all_lines.append({"page": pno, "y": r[0]["yc"], "items": [(round(b["x0"]), b["t"]) for b in r]})
    return all_lines


def find_header(lines):
    """找含 应得/实发/人数 的表头行，返回 {列名: x} 与行号"""
    for i, ln in enumerate(lines):
        joined = " ".join(t for _, t in ln["items"])
        if ("实发" in joined or "应得" in joined) and ("单位" in joined or "人数" in joined):
            return i, {t: x for x, t in ln["items"]}
    return None, None


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    as_json = '--json' in sys.argv
    if not args:
        print("用法: python ocr_payroll.py <pdf> [--json]")
        return
    pdf = args[0]
    lines = ocr_lines(pdf)
    hi, head = find_header(lines)
    if hi is None:
        print(json.dumps({"error": "没认出表头", "lines": [" ".join(t for _, t in ln["items"]) for ln in lines[:6]]}, ensure_ascii=False))
        return
    # 表头两行（有些表头折成两行），合并取列名位置
    head_all = []
    for ln in lines[max(0, hi - 1):hi + 2]:
        head_all.extend(ln["items"])
    def col_x(*names):
        for x, t in head_all:
            if any(n in t for n in names):
                return x
        return None
    cols = {
        "idx": col_x("序号"),
        "unit": col_x("单位"),
        "people": col_x("人数"),
        "bt": col_x("电脑"),          # 电脑补助（表头可能折行成「电脑」+「补助」）
        "tx": col_x("通讯费"),
        "gross": col_x("应得"),
        "net": col_x("实发"),
        "tax": col_x("代扣税"),
        "pension": col_x("养老金"),
        "medical": col_x("医疗金"),
        "unemp": col_x("失业金"),
        "fund": col_x("住房金"),
        "life": col_x("生活费"),
    }
    # ⚠️ 列间距只有约 72px，原来用固定 tol=90 会把数字吸到相邻列（养老取成应得、个税丢失）。
    #    改成：tol = 相邻列最小间距的一半（30~70），并按"最近且不重复"全局贪心配对。
    col_xs = sorted(v for v in cols.values() if v is not None)
    gaps = [b - a for a, b in zip(col_xs, col_xs[1:]) if b - a > 10]
    tol = max(30, min(70, (min(gaps) if gaps else 72) / 2))
    num_cols = [(k, v) for k, v in cols.items() if v is not None and k not in ("idx", "unit")]

    def assign(items):
        """把一行里的数字分配给各金额列：距离最近且一列只用一次"""
        vals = []
        for x, t in items:
            v = to_num(t)
            if v is not None:
                vals.append((x, v))
        out = {k: None for k, _ in num_cols}
        pairs = []
        for i, (x, v) in enumerate(vals):
            for name, cx in num_cols:
                pairs.append((abs(x - cx), i, name))
        pairs.sort()
        used_v, used_c = set(), set()
        for d, i, name in pairs:
            if d > tol:
                break
            if i in used_v or name in used_c:
                continue
            out[name] = vals[i][1]
            used_v.add(i)
            used_c.add(name)
        return out

    rows = []
    for ln in lines[hi + 1:]:
        items = ln["items"]
        txt = " ".join(t for _, t in items)
        if "合计" in txt and len(items) < 6:
            continue
        # 单位名称：第二列位置的文字（非纯数字）
        unit = None
        for x, t in items:
            if cols["unit"] is not None and abs(x - cols["unit"]) < 260 and to_num(t) is None and len(t) > 1:
                if not re.search(r'工资单|\.xlsx', t) or '项目部' in t or '工程' in t:
                    if unit is None:
                        unit = t
        if not unit:
            continue
        v = assign(items)
        # 自洽校验：应得 − 各扣款 = 实发（差 0.01 元内算平），不平则标记，供人工复核
        deducts = [v.get(k) for k in ("pension", "unemp", "medical", "fund", "life", "tax")]
        deducts = [x for x in deducts if x is not None]
        check = None
        if v.get("gross") is not None and v.get("net") is not None and deducts:
            check = round(v["gross"] - sum(deducts) - v["net"], 2)
        rows.append({
            "unit": unit,
            "people": v.get("people"),
            "bt": v.get("bt"),
            "tx": v.get("tx"),
            "gross": v.get("gross"),
            "net": v.get("net"),
            "tax": v.get("tax"),
            "pension": v.get("pension"),
            "medical": v.get("medical"),
            "unemp": v.get("unemp"),
            "fund": v.get("fund"),
            "life": v.get("life"),
            "check": check,
            "raw": txt[:200],
        })
    out = {"pdf": str(pdf), "headerCols": cols, "rows": rows}
    if as_json:
        print(json.dumps(out, ensure_ascii=False))
    else:
        print("列坐标:", {k: v for k, v in cols.items() if v})
        for r in rows:
            print(f'{str(r["unit"])[:28]:30} 人数{r["people"] or "":>4} 应得{r["gross"] or 0:>12.2f} 实发{r["net"] or 0:>12.2f}')


if __name__ == '__main__':
    main()
