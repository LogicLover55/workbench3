// 纯函数：NCC 凭证号断号检测（不依赖 Vue / DOM，node 测试可直接 import）
//
// 口径（2026-12-14 用户第 2 条）：
//   - 分组键 = 账簿 + 会计年度 + 期间。NCC 的凭证号是按「期间」连续编排的，跨期不连续是正常的；
//   - 期间内的号从 1 号起算，缺的号即为断号（含 1 号起头的缺号：NCC 侧删除凭证会留下这种缺口）；
//   - 连续缺号合并成「一段」，KPI 报的是段数（「断号 1 处」= 缺 7、8、9 号），不是缺号个数；
//   - 号不合法（非正整数）或该期一张都没有的行直接跳过，不参与分段。
// 只做诊断，不阻断任何流程：NCC 允许整理凭证号，断号也可能是有意的。

const numOf = v => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** 已排序去重的号 → 缺失号的连续段 [from, to, count]；从 1 号起算 */
export function missingRuns(nums) {
  const out = [];
  let prev = 0;
  for (const n of nums || []) {
    if (!Number.isInteger(n) || n <= 0) continue;
    if (n > prev + 1) out.push({ from: prev + 1, to: n - 1, count: n - 1 - prev });
    if (n > prev) prev = n;
  }
  return out;
}

/** 段 → 人话：「7、8、9」「7~9（3 个）」「7 起（3 个）」 */
export function runText(run) {
  if (!run) return '';
  if (run.count === 1) return String(run.from);
  if (run.from === 1) return `1~${run.to}（${run.count} 个）`;
  return `${run.from}~${run.to}（${run.count} 个）`;
}

/**
 * 断号检测。
 * @param {Array<{book?:string, fiscalYear?:number|string, period?:number|string, voucherNo?:number|string, vanished?:boolean}>} rows
 * @returns {{count:number, missing:number, groups:Array<{key:string,book:string,fiscalYear:number|null,period:number,count:number,missing:number,max:number,runs:Array}>}}
 *   count = 断号处数（连续缺号合为一段），missing = 缺号总个数，groups 只含有断号的期。
 */
export function numberGaps(rows) {
  const byKey = new Map();
  for (const r of rows || []) {
    if (!r || r.vanished) continue;
    const book = r.book == null ? '' : String(r.book);
    const period = numOf(r.period);
    const no = numOf(r.voucherNo);
    if (!book || period == null || no == null) continue;
    const fyRaw = r.fiscalYear == null ? '' : String(r.fiscalYear);
    const fy = /^\d{4}$/.test(fyRaw) ? Number(fyRaw) : null;
    const key = `${book}|${fy == null ? '' : fy}|${period}`;
    let g = byKey.get(key);
    if (!g) { g = { key, book, fiscalYear: fy, period, nos: [] }; byKey.set(key, g); }
    g.nos.push(no);
  }
  const groups = [];
  let count = 0, missing = 0;
  for (const g of byKey.values()) {
    const nos = [...new Set(g.nos)].sort((a, b) => a - b);
    const runs = missingRuns(nos);
    if (!runs.length) continue;
    const missCount = runs.reduce((s, x) => s + x.count, 0);
    count += runs.length;
    missing += missCount;
    groups.push({ key: g.key, book: g.book, fiscalYear: g.fiscalYear, period: g.period, count: runs.length, missing: missCount, max: nos[nos.length - 1], runs });
  }
  groups.sort((a, b) => (a.book === b.book ? (a.fiscalYear === b.fiscalYear ? a.period - b.period : (a.fiscalYear || 0) - (b.fiscalYear || 0)) : String(a.book).localeCompare(String(b.book))));
  return { count, missing, groups };
}

/** 期间的短文本：2026-11 期（年度缺失时只给月份） */
export function periodText(g) {
  const p = String(g.period).padStart(2, '0');
  return g.fiscalYear == null ? `${p} 期` : `${g.fiscalYear}-${p} 期`;
}

/**
 * 断号结论 → 一句人话（KPI 悬停用）。文案放在这里而不是页面里：
 * 页面文件有「不得手工拼接字段文本」的静态检查（kv 区块统一走 KeyValue），规则层出结论、页面只渲染。
 * @param {{count:number,missing:number,groups:Array}} g  numberGaps 的返回值
 * @param {(book:string)=>string} [nameOfBook]  账簿码 → 中文名；不给就原样显示账簿码
 */
export function gapSummary(g, nameOfBook) {
  const nm = b => (typeof nameOfBook === 'function' ? (nameOfBook(b) || b) : b) || '';
  if (!g || !g.count) return '各期凭证号从 1 号起连续，没有缺号。';
  const parts = g.groups.slice(0, 6).map(x => `${nm(x.book)} ${periodText(x)} 缺 ${x.runs.map(runText).join('、')}`);
  return `${g.count} 处断号、共缺 ${g.missing} 个号（点一下只看这些期间）：${parts.join('；')}` + (g.groups.length > 6 ? `；等 ${g.groups.length} 个期间` : '');
}
