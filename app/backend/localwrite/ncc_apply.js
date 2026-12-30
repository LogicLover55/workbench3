'use strict';
/**
 * NCC 写入成功后的本地回写钩子（gateway/index.js#afterVerified → localApply）。
 *
 * 2026-12-09 之前 server.js 没给网关传 localApply，导致：NCC 写入成功、回读校验也通过，
 * 本地 voucher_draft 却永远停在 draft、ncc_pk_voucher 为空 —— 页面看着像"没写进去"。
 * 本模块补的就是这一步。
 *
 * 口径与 2.1 draftRepo.markWritten 一致（列名逐个对齐）：
 *   status='entered' / ncc_pk_voucher / ncc_num / written_at / written_by / write_json，
 *   并清 ncc_vanished_at / ncc_vanish_note（重新写入成功 = 又有凭证了，0018 的删除软标记必须撤掉）。
 * 刻意不做的事：不在这里造 ncc_voucher / ncc_voucher_line（那是 NCC 同步的权威数据，
 *   由 syncDaily 抓回；先造假行会让余额/凭证清单读模型读到未经回读的数据）。
 *
 * ⚠️ 2026-12-10 修订（用户第 1 条：早上写的 88/89 号「没有分录预览」+「提交易税失败」）：
 *   ① 期间格式：voucher_draft.period 是 'YYYY-MM'（2026-11），而 ncc_voucher.period 全库是 'MM'（11）。
 *      原来直接把 d.period 写进镜像，于是 sources.js / yishuiActionService 拼 bookPeriod 时变成
 *      '2026-2026-11'，网关 preDecide 判「bookPeriod 应为 YYYY-MM」整批拒绝 —— 用户看到的是
 *      「提交易税失败」，下一次同步把 period 归一成 '11' 后又能提交，所以像「刷新不及时」。
 *      这里在写入前把期间归一为两位月份（与 ncc_voucher 全库口径一致）。
 *   ② 分录：镜像只写了凭证头，line_count 有值但 ncc_voucher_line 一行没有，凭证详情「分录」空白
 *      （用户说的「没有分录预览信息」），易税回写的费用类型推导也因为拿不到成本科目而退化。
 *      现在按本次写入的草稿分录补一份行（科目路径/名称取本地 ncc_ref 科目缓存）；
 *      权威数据仍以 NCC 同步/「刷新分录」为准，会整表覆盖（p7/refresh_lines.js#doRefresh）。
 *      行上 source 记 draft_write，便于审计区分「我们写的」与「NCC 抓回来的」。
 * 回写后按草稿的 oa_ids 重算一次单据状态（失败不影响回写本身，结果带回调用方）。
 *
 * 只在网关判定 verified 后被调用；result 形如 { pk, num, period, totalDebit }（catalog.parse 的产物）。
 */
const { withWriteTx, now, logOperation, cfg } = require('./_core');

/** 辅助核算 kind → 中文（ncc_voucher_line.aux_json 与 NCC 同步回来的「客商：X」同格式） */
const AUX_LABEL = { person: '人员', counterparty: '客商', team: '班组', project: '项目' };

function parseIds(s) { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a.map(Number).filter(n => Number.isInteger(n) && n > 0) : []; } catch (e) { return []; } }

/**
 * 期间归一为两位月份（ncc_voucher.period 全库口径）。
 * 入参可能是 '11' / '2026-11' / 11，出参统一 '11'。归一不了就原样返回，交给上层报错。
 */
function period2(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s.slice(5, 7);
  if (/^\d{1,2}$/.test(s)) return s.padStart(2, '0');
  return s;
}

function applyNccVoucherWrite(row, result) {
  if (!row || row.target !== 'ncc' || row.action !== 'voucher.insert') return { skipped: true, reason: '非 NCC 凭证写入，无需回写' };
  const pk = result && result.pk;
  if (!pk) throw new Error('写入结果缺 pk_voucher，不能回写草稿（本地不猜 PK）');
  const num = result.num == null || result.num === '' ? null : Number(result.num);

  const out = withWriteTx((db) => {
    const d = db.prepare('SELECT id, draft_no, book, fiscal_year, period, voucher_date, summary, attachment, total_debit_cents, total_credit_cents, oa_ids, status, ncc_pk_voucher, lines_json, meta_json, source_type FROM voucher_draft WHERE draft_no=?').get(String(row.object_id));
    if (!d) throw new Error(`本地无草稿 ${row.object_id}`);
    const ts = now();
    db.prepare(`UPDATE voucher_draft SET status='entered', ncc_pk_voucher=?, ncc_num=?, written_at=?, written_by=?,
        write_json=?, ncc_vanished_at=NULL, ncc_vanish_note=NULL, updated_at=? WHERE id=?`).run(
      String(pk), num, ts, 'gateway',
      JSON.stringify({ via: 'gateway', outboxId: row.id, pk, num, period: result.period || null, totalDebit: result.totalDebit || null }),
      ts, d.id,
    );
    logOperation(db, {
      operationType: 'voucher.nccWrite', objectType: 'voucher_draft', objectId: String(d.id),
      before: { status: d.status, pk: d.ncc_pk_voucher || null },
      after: { status: 'entered', pk: String(pk), num, outboxId: row.id },
      operator: 'gateway',
    });

    // 本地镜像 + 关系：与 2.1 voucherDraftService 写入路径逐项同口径（那边在只读 shim 里跑不了，这里重写）。
    //   ① ncc_voucher 镜像（下次同步按 pk upsert，不会重复；已由同步抓到的行不动）
    //   ② oa_voucher_relation：本次占用金额 = 各单金额（合并凭证每单各占各的），source='draft_write'
    //   ③ invoice_voucher_relation：草稿行上的发票挂到本凭证，writeback_status='pending'
    // 不做这三步 → 闭环第 7 项（三方金额一致）永远拿不到 voucher.checks，单据会被判"金额不一致"。
    const lines = (() => { try { return JSON.parse(d.lines_json || '[]'); } catch (e) { return []; } })();
    const meta = (() => { try { return JSON.parse(d.meta_json || '{}'); } catch (e) { return {}; } })();
    db.prepare(`INSERT OR IGNORE INTO ncc_voucher
      (pk_voucher,book,fiscal_year,period,voucher_no,voucher_date,summary,debit_cents,credit_cents,
       line_count,posting_status,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      String(pk), d.book, d.fiscal_year, period2(d.period), num, d.voucher_date, d.summary,
      d.total_debit_cents, d.total_credit_cents, lines.length, 'unposted', ts, ts, ts, ts,
    );
    const v = db.prepare('SELECT id, book, period, voucher_no FROM ncc_voucher WHERE pk_voucher=? AND vanished_at IS NULL').get(String(pk));
    const voucherId = v ? v.id : null;
    // 2026-12-28 项目负责人：计息草稿写入 NCC 时自动声明「本凭证无流程」(oa_exempt=1)——
    //   计息凭证没有 OA 单据可关联，不自动声明会停在「待关联单据」还要去凭证页点一下；
    //   开关/草稿来源/备注取 oa-interest.json#voucher.autoOaExempt；写入后仍可在凭证页撤销。
    let autoExempt = null;
    const AE = (((cfg().rules || {}).oaInterest || {}).voucher || {}).autoOaExempt || {};
    if (voucherId && AE.enabled === true && AE.sourceType && String(d.source_type || '') === String(AE.sourceType)) {
      const cur = db.prepare('SELECT oa_exempt, oa_exempt_note FROM ncc_voucher WHERE id=?').get(voucherId);
      if (cur && Number(cur.oa_exempt || 0) !== 1) {
        db.prepare('UPDATE ncc_voucher SET oa_exempt=1, oa_exempt_note=?, oa_exempt_by=?, oa_exempt_at=?, updated_at=? WHERE id=?')
          .run(AE.note, 'gateway', ts, ts, voucherId);
        logOperation(db, {
          operationType: 'voucher_oa_exempt', objectType: 'voucher', objectId: String(voucherId),
          before: { oa_exempt: Number(cur.oa_exempt || 0), note: cur.oa_exempt_note || null },
          after: { oa_exempt: 1, note: AE.note, auto: AE.sourceType },
          operator: 'gateway',
        });
        autoExempt = AE.note;
      }
    }
    // ①b 分录：镜像补一份本次写入的草稿分录（否则凭证详情「分录」空白、易税费用类型推导退化）。
    //     权威数据由 syncDaily / 「刷新分录」整表覆盖，这里只在本地一行都没有时才补，不覆盖已有行。
    let linesSeeded = 0;
    if (voucherId) {
      const has = db.prepare('SELECT COUNT(*) c FROM ncc_voucher_line WHERE voucher_id=?').get(voucherId).c;
      if (!has && lines.length) {
        const subj = db.prepare("SELECT name, path FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?");
        const insLine = db.prepare(`INSERT INTO ncc_voucher_line
          (voucher_id,line_no,direction,subject_path,subject_code,subject_name,summary,debit_cents,credit_cents,aux_json,line_date)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
        let i = 0;
        for (const l of lines) {
          const cents = Number(l.amountCents);
          if (!Number.isInteger(cents)) continue;
          const code = String(l.subjectCode || '');
          const ref = code ? subj.get(d.book, code) : null;
          i++;
          insLine.run(voucherId, Number(l.no) || i, l.side === 'debit' ? '借' : '贷',
            (ref && ref.path) || null, code || null, (ref && ref.name) || l.subjectName || null,
            l.summary || d.summary || null,
            l.side === 'debit' ? cents : 0, l.side === 'debit' ? 0 : cents,
            l.aux ? JSON.stringify(Object.entries(l.aux).map(([k, v2]) => `${AUX_LABEL[k] || k}：${v2}`)) : null,
            d.voucher_date || null);
        }
        linesSeeded = i;
      }
    }
    let rel = { oa: 0, invoice: 0 };
    if (voucherId) {
      const up = db.prepare(`INSERT INTO oa_voucher_relation
        (oa_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,confirmed_by,confirmed_at,
         allocation_cents,allocation_mode,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(oa_id,voucher_id) DO UPDATE SET
          allocation_cents=excluded.allocation_cents, allocation_mode=excluded.allocation_mode,
          relation_source=excluded.relation_source, confirmed=1, confirmed_by=excluded.confirmed_by,
          confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`);
      for (const doc of (meta.docs || [])) {
        if (!doc || !doc.oaId) continue;
        up.run(Number(doc.oaId), voucherId, 'draft_write', 100, `draft:${d.draft_no}`, 'v3-gateway', 1, 'gateway', ts,
          Number(doc.amountCents || 0), 'full', ts, ts);
        rel.oa++;
      }
      const invIds = [...new Set(lines.flatMap(l => l.invoiceIds || []))].map(Number).filter(Boolean);
      const insInv = db.prepare(`INSERT INTO invoice_voucher_relation
        (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,writeback_status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(invoice_id,voucher_id) DO NOTHING`);
      for (const iid of invIds) { insInv.run(iid, voucherId, 'draft_write', 100, `draft:${d.draft_no}`, 'v3-gateway', 1, 'pending', ts, ts); rel.invoice++; }
    }

    // 绑定：本地已有该凭证行才绑（不凭空造行）
    let bind = 'pending_sync';
    if (v) {
      const old = db.prepare('SELECT id FROM voucher_bind WHERE draft_id=? AND pk_voucher=?').get(d.id, String(pk));
      if (old) bind = 'exists';
      else {
        db.prepare(`INSERT INTO voucher_bind (voucher_id,draft_id,pk_voucher,book,period,voucher_no,bound_by,bound_at,verify_json)
            VALUES (?,?,?,?,?,?,?,?,?)`).run(
          v.id, d.id, String(pk), v.book, v.period, v.voucher_no, 'gateway', ts,
          JSON.stringify({ method: 'gateway_verified', outboxId: row.id, at: ts, num }),
        );
        bind = 'bound';
      }
    }
    return { draftId: d.id, draftNo: d.draft_no, pk: String(pk), num, bind, relations: rel, oaIds: parseIds(d.oa_ids), statusBefore: d.status, linesSeeded, periodWritten: period2(d.period), autoExempt };
  });

  let recalc = null;
  if (out.oaIds.length) {
    try {
      const st = require('./sync').recalc({ docIds: out.oaIds, apply: true });
      recalc = { changed: st.changed || 0, byStatus: st.byStatus || {} };
    } catch (e) {
      recalc = { error: e && e.message ? e.message : String(e) };
    }
  }
  return { ...out, recalc };
}

module.exports = { applyNccVoucherWrite, _internal: { period2 } };
