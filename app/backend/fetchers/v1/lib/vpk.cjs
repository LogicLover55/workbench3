// 凭证 PK 引用（2026-10-27 定稿）
//
// 背景：NCC 删号/重排后，同一句「09期45号」在不同时间指向不同凭证。
// 结论：号只是 PK 的当前显示名，OA ↔ 易税 ↔ NCC 的关联一律以 pk_voucher 为准。
//
// ref 语法（统一存进 oa_overrides[fdId].voucherPk）：
//   "ID0022"                单凭证
//   "1001AS...、1001AS..."                拆分多凭证（顺序与 voucherNo 对应）
//   兼容老数据：ref 里若是「09期45号」形态，按号现查 PK 再继续
//
// 索引来源：data/ncc_index_<book>.json（{pk, period, num, date}），
//           或 db/read.js 的 nccIndexAll()（结构与上一致）。
const VNO_RE = /^(\d{1,2})期(\d{1,4})号$/;
const NO_LOOSE_RE = /^(\d{1,2})[期\-—.](\d{1,4})号?$/;

const pad2 = (x) => String(x).padStart(2, "0");
const normNo = (period, num) => `${pad2(period)}期${Number(num)}号`;
const yearOf = (v) => {
  const d = String(v.date || v.prepareddate || "");
  const y = d.slice(0, 4);
  return /^20\d{2}$/.test(y) ? Number(y) : null;
};

function make(idxAll) {
  const all = idxAll || {};
  const maps = new Map();          // book → { byPk, byNo, byNoAll }
  function mapOf(book) {
    if (maps.has(book)) return maps.get(book);
    const byPk = new Map(), byNo = new Map(), byNoAll = new Map();
    for (const v of all[book] || []) {
      const pk = String(v.pk || "");
      if (!pk) continue;
      const item = {
        pk, period: pad2(v.period), num: Number(v.num),
        vno: normNo(v.period, v.num), date: String(v.date || v.prepareddate || "").slice(0, 10),
        explanation: v.explanation || "", year: yearOf(v),
      };
      byPk.set(pk, item);
      const k = item.vno;
      if (!byNoAll.has(k)) byNoAll.set(k, []);
      byNoAll.get(k).push(item);
      if (!byNo.has(k)) byNo.set(k, item);
    }
    const m = { byPk, byNo, byNoAll };
    maps.set(book, m);
    return m;
  }
  function reset() { maps.clear(); }

  /**
   * 解析 ref 串 → [{raw, pk, mode:"pk"|"no"|"unparsed"}]
   * unparsed：既不是规范凭证号、也不像 pk（如台账遗留的「凭证13号」缺期数）→ 不算失联，交人工补全
   */
  function parse(refStr) {
    return String(refStr || "")
      .split(/[、,，\s]+/).map(s => s.trim()).filter(Boolean)
      .map(raw => {
        if (VNO_RE.test(raw)) return { raw, pk: "", mode: "no", vno: raw };
        const m = NO_LOOSE_RE.exec(raw);
        if (m) return { raw, pk: "", mode: "no", vno: normNo(m[1], m[2]) };
        if (/^[0-9A-Za-z]{12,}$/.test(raw)) return { raw, pk: raw, mode: "pk" };
        return { raw, pk: "", mode: "unparsed" };
      });
  }

  /** 名 → pk（找不到返回 ""） */
  function pkOf(book, vno) {
    const m = VNO_RE.exec(String(vno || "").trim()) || NO_LOOSE_RE.exec(String(vno || "").trim());
    if (!m) return "";
    const it = mapOf(book).byNo.get(normNo(m[1], m[2]));
    return it ? it.pk : "";
  }

  /** pk → 当前凭证（找不到 = 该凭证已从 NCC 删除） */
  function of(book, pk) { return mapOf(book).byPk.get(String(pk || "")) || null; }

  /**
   * 按 PK 跟随重排
   * @returns {{pks:[], vnos:[], items:[], missing:[{ref,mode}], moved:[{pk,from,to}], deleted:[pk]}}
   *   moved：PK 仍在，但号与「填写时的号」不同（说明被重排过）
   */
  function follow(book, refStr, filledNo) {
    const refs = parse(refStr);
    const filled = String(filledNo || "").split(/[、,，\s]+/).map(s => s.trim()).filter(Boolean);
    const out = { pks: [], vnos: [], items: [], missing: [], unparsed: [], moved: [], deleted: [] };
    refs.forEach((rf, i) => {
      if (rf.mode === "unparsed") { out.unparsed.push(rf.raw); return; }
      const it = rf.mode === "pk" ? of(book, rf.pk) : (mapOf(book).byNo.get(rf.vno) || null);
      if (!it) { out.missing.push(rf); return; }
      out.pks.push(it.pk); out.vnos.push(it.vno); out.items.push(it);
      const before = filled[i] || (rf.mode === "no" ? rf.vno : "");
      if (before && before !== it.vno) out.moved.push({ pk: it.pk, from: before, to: it.vno });
    });
    return out;
  }

  /** 由号串生成 PK 串（保存时固化用），未解析出的号保留原样 */
  function refOf(book, vnoStr) {
    const parts = String(vnoStr || "").split(/[、,，\s]+/).map(s => s.trim()).filter(Boolean);
    return parts.map(s => pkOf(book, s) || s).join("、");
  }

  /** 批量：pk 集合是否包含给定凭证号对应的 pk */
  function hasPk(book, pkSet, vno) {
    const pk = pkOf(book, vno);
    return !!(pk && pkSet && pkSet.has(pk));
  }

  return { parse, pkOf, of, follow, refOf, hasPk, reset, mapOf };
}

module.exports = { make, normNo, pad2, VNO_RE, NO_LOOSE_RE };
