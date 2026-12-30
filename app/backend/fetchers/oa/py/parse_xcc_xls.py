# -*- coding: utf-8 -*-
"""
携程商旅结算明细 xls → 按项目分摊行（JSON）

数据源：携程对公差旅报销单（XCCLRZBX）的附件「X月携程商旅结算明细汇总导出数据.xls」，
       第一个 sheet「商旅平台分摊费用明细表」：序号 | 项目 | 酒店 | 高铁票 | 飞机 | 合计 | 备注

用法：python tools/parse_xcc_xls.py <xls路径> [--json]
"""
import sys, json, re
from pathlib import Path
import xlrd


def to_num(v):
    if isinstance(v, float):
        return v
    t = str(v == None and '' or v).replace(',', '').replace('，', '').strip()
    if re.match(r'^-?\d+(\.\d+)?$', t):
        return float(t)
    return None


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    as_json = '--json' in sys.argv
    if not args:
        print('用法: python parse_xcc_xls.py <xls> [--json]')
        return
    wb = xlrd.open_workbook(args[0])
    # 找「分摊费用明细」那张表
    sh = None
    for name in wb.sheet_names():
        if '分摊' in name:
            sh = wb.sheet_by_name(name)
            break
    if sh is None:
        sh = wb.sheet_by_index(0)
    # 表头行 = 含「项目」的行
    hi = None
    for r in range(min(sh.nrows, 8)):
        if '项目' in str(sh.cell_value(r, 1)):
            hi = r
            break
    if hi is None:
        print(json.dumps({'error': '没找到表头'}, ensure_ascii=False))
        return
    head = [str(sh.cell_value(hi, c)) for c in range(sh.ncols)]
    iName = next(i for i, x in enumerate(head) if '项目' in x)
    iHotel = next((i for i, x in enumerate(head) if '酒店' in x), None)
    iRail = next((i for i, x in enumerate(head) if '高铁' in x or '火车' in x), None)
    iAir = next((i for i, x in enumerate(head) if '飞机' in x or '机票' in x), None)
    iTot = next(i for i, x in enumerate(head) if '合计' in x)
    rows = []
    for r in range(hi + 1, sh.nrows):
        name = str(sh.cell_value(r, iName)).strip()
        if not name or '合计' in name:
            continue
        total = to_num(sh.cell_value(r, iTot))
        if total is None:
            continue
        rows.append({
            'unit': name,
            'hotel': to_num(sh.cell_value(r, iHotel)) if iHotel is not None else None,
            'rail': to_num(sh.cell_value(r, iRail)) if iRail is not None else None,
            'air': to_num(sh.cell_value(r, iAir)) if iAir is not None else None,
            'total': total,
        })
    out = {'file': str(Path(args[0]).name), 'sheets': wb.sheet_names(), 'rows': rows}
    if as_json:
        print(json.dumps(out, ensure_ascii=False))
    else:
        print('sheet:', wb.sheet_names())
        for x in rows:
            print(f"{x['unit'][:28]:30} 酒店{x['hotel'] or 0:>10.2f} 高铁{x['rail'] or 0:>10.2f} 飞机{x['air'] or 0:>10.2f} 合计{x['total']:>12.2f}")


if __name__ == '__main__':
    main()
