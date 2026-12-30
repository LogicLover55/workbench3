'use strict';
/**
 * 借款单「收款信息」子表补抓（2026-12-11 移植 2.1 `workbench2/tools/fetch_loan_payee.js`）
 *
 * 背景（用户 2026-12-11 第 4 条）：DR-NH-202612-017/018/019（借款单 71630 / 586910 / 50000）
 * 生成的草稿全部落到「借 122111 其他应收款\职工借款（人员=申请人）/ 贷 100501 内部往来\内行存款」，
 * 而同为借款单的 014（292450）却能挂到「22020202 应付账款\劳务费\付款额 + 客商」。
 * 差别只有一个：**有没有读到收款单位**。项目借款凭单 JKPD(YS) 的收款方不在主表，在子表
 * 「收款信息」(fd_skxxx)：
 *   fd_skxxskr_text    供应商收款人（公司名）  ← 判「公司借款 / 职工借款」的唯一依据
 *   fd_skxxsjskr_text  实际收款人（经办人）    ← 不作为记账依据
 *   fd_skxxskje        收款金额
 * 2.1 有专用工具抓这个子表（2026-11-09 建，最后一次跑 2026-11-30），3.0 的同步链路没有这一步，
 * 于是 11-30 之后新完成的借款单 oa_document_field 里完全没有 payee_company →
 * voucherDraftService.loadDoc 拿到 payeeCompany=null → rules/voucherRender#renderLoan
 * 判定 isStaff=true → 职工借款。数据在 OA 里一直都在，只是没人抓。
 *
 * 与 2.1 原件的差异（只在适配层，抓取/解析口径逐字不变）：
 *   1. db 层换 3.0（dbm.open + withWriteTx）；目标查询带 business_scope='in_scope'。
 *   2. 3.0 的 oa_document_field **没有 (oa_id, field_name) 唯一索引**，2.1 的
 *      `ON CONFLICT(oa_id, field_name) DO UPDATE` 用不了 → 先查 id 再 UPDATE / INSERT，
 *      is_manual=1 的行一律不覆盖（人工填的优先）。
 *   3. 默认只抓「还没有 payee_company」的单（幂等，可反复点）；需要重抓时传 force。
 *
 * 用法（POST /api/settings/loan-payee，body.trigger='ui' 才接管）：
 *   { apply:false }                    干跑：只抓不落库（默认）
 *   { apply:true }                     落库
 *   { onlyPending:true }               只抓未闭环的
 *   { fdIds:['1a1c...'] }              指定单据
 *   { force:true }                      连已有 payee_company 的也重抓
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { withWriteTx, logOperation, now, err, cfg } = require('./_core');
const dbm = require('../repo/db');

const VERSION = 'loan-payee-v1';
const BASE_HOST = 'www.oa.example.com';
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const BATCH = 10;

const LABELS = [
  ['company', '收款信息.供应商收款人', 'payee_company'],
  ['person', '收款信息.实际收款人', 'payee_person'],
  ['amount', '收款信息.收款金额', 'receipt_row_amount'],
  ['bank', '收款信息.收款银行名称', 'payee_bank'],
  ['acctNo', '收款信息.银行卡号', 'payee_acct_no'],
];

function labelMap() {
  try { return JSON.parse(fs.readFileSync(path.join(cfg().root, 'config', 'oa-field-map.json'), 'utf8')).map || {}; }
  catch (e) { return {}; }
}

// ---------- 页面内执行体（照搬 2.1：直接 fetch 详情页，不渲染 iframe） ----------
async function IN_PAGE_PAYEE(ids) {
  const out = [];
  for (const fd of ids) {
    try {
      const html = await fetch('/km/review/km_review_main/kmReviewMain.do?method=view&fdId=' + fd,
        { credentials: 'include' }).then(r => r.text());
      if (!html || html.length < 2000) { out.push({ fd, error: 'empty:' + (html || '').length }); continue; }
      // 子表行字段：name="extendDataFormInfo.value(fd_skxxx.0.fd_skxxskr_text)" ... value="..."
      // 模板行是 fd_skxxx.!{index}.…，正则只要数字行号，天然被排除
      const vals = {};
      for (const m of html.matchAll(/name="extendDataFormInfo\.value\((fd_[A-Za-z0-9_]+\.[0-9]+\.fd_[A-Za-z0-9_]+)\)"[^>]*?\bvalue="([^"]*)"/g)) {
        if (!(m[1] in vals)) vals[m[1]] = m[2];
      }
      const rowsMap = {};
      for (const k in vals) {
        const p = k.split('.');
        if (p[0] !== 'fd_skxxx') continue;
        const idx = Number(p[1]);
        (rowsMap[idx] = rowsMap[idx] || { row: idx })[p[2]] = vals[k];
      }
      const rows = Object.keys(rowsMap).map(Number).sort((a, b) => a - b).map(i => {
        const r = rowsMap[i];
        return {
          row: i,
          company: String(r.fd_skxxskr_text || '').trim(),
          person: String(r.fd_skxxsjskr_text || '').trim(),
          amount: String(r.fd_skxxskje || '').trim(),
          bank: String(r.fd_skxxskyhmc || '').trim(),
          acctNo: String(r.fd_skxxyhkh || '').trim(),
        };
      }).filter(r => r.company || r.person || r.amount);
      const docNo = (html.match(/name="fdNumber"\s+value="([^"]+)"/) || [])[1] || '';
      out.push({ fd, docNo, rows });
    } catch (e) {
      out.push({ fd, error: String(e && e.message || e) });
    }
  }
  return JSON.stringify(out);
}

// ---------- CDP ----------
function cdpPage() {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: CDP_PORT, path: '/json' }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => {
        let tabs;
        try { tabs = JSON.parse(d); } catch (e) { return reject(err('OA_TODO_NO_CDP', 'CDP /json 解析失败')); }
        const t = tabs.filter(x => x.type === 'page').find(p => (p.url || '').includes(BASE_HOST));
        if (!t) return reject(err('OA_TODO_NO_CDP', '未找到已登录的 OA 标签页（Chrome 9222 需开着 OA）'));
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        const pend = new Map();
        let id = 0;
        ws.onmessage = ev => {
          const m = JSON.parse(ev.data);
          if (m.id && pend.has(m.id)) {
            const p = pend.get(m.id); pend.delete(m.id);
            m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
          }
        };
        ws.onopen = () => resolve({
          ws,
          send: (method, params) => new Promise((res2, rej) => {
            const mid = ++id; pend.set(mid, { res: res2, rej });
            ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
          }),
        });
        ws.onerror = () => reject(err('OA_TODO_NO_CDP', 'CDP WebSocket 连接失败'));
      });
    }).on('error', e => reject(err('OA_TODO_NO_CDP', `CDP ${CDP_PORT} 连不上：${e.message}`)));
  });
}

/** 目标单据：借款类型、有 fd_id、在范围内；默认只抓还没 payee_company 的 */
function targets(db, opt = {}) {
  const where = ["d.process_type='loan'", "IFNULL(d.fd_id,'')<>''", "d.business_scope='in_scope'"];
  const args = [];
  if (opt.onlyPending) where.push("d.processing_status<>'closed'");
  if (Array.isArray(opt.fdIds) && opt.fdIds.length) {
    where.push(`d.fd_id IN (${opt.fdIds.map(() => '?').join(',')})`);
    args.push(...opt.fdIds.map(String));
  }
  if (opt.force !== true) {
    // 已抓到的不再抓：有 payee_company（抓到公司）或已有 receipt_rows（抓到明细）的直接跳过。
    // 「查过但 OA 里就是空」的另记 receipt_rows='[]' 当标记 —— 7 天内不重扫（同报销「确认无票」的
    // 冷却口径 WB3_REIMB_SKIP_DAYS），避免每轮同步白打这些 OA 详情页（2026-12-11 实测 33 单里 9 单是空单，
    // 按老条件天天重扫 ≈14s/轮）；超过 7 天或传 force 都会再查一次，OA 后来补填的收款方能被捡回来。
    const days = Number(process.env.WB3_LOAN_PAYEE_SKIP_DAYS);
    const skipDays = Number.isFinite(days) ? days : 7;
    where.push(`NOT EXISTS (SELECT 1 FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='payee_company')`);
    if (skipDays > 0) {
      where.push(`NOT EXISTS (SELECT 1 FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='receipt_rows'
        AND (f.field_value<>'[]' OR f.fetched_at > datetime('now','localtime',?)))`);
      args.push(`-${skipDays} days`);
    } else {
      where.push(`NOT EXISTS (SELECT 1 FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='receipt_rows' AND f.field_value<>'[]')`);
    }
  }
  let sql = `SELECT d.id, d.doc_no, d.fd_id, d.processing_status FROM oa_document d WHERE ${where.join(' AND ')} ORDER BY d.id`;
  if (Number(opt.limit) > 0) sql += ' LIMIT ' + Number(opt.limit);
  return db.prepare(sql).all(...args);
}

/** 落一条字段：有则 UPDATE（is_manual=1 不动），无则 INSERT */
function putField(db, oaId, label, key, value, ts) {
  const cur = db.prepare('SELECT id, is_manual FROM oa_document_field WHERE oa_id=? AND field_name=? ORDER BY id LIMIT 1').get(oaId, label);
  if (cur) {
    if (Number(cur.is_manual) === 1) return { skippedManual: true };
    db.prepare(`UPDATE oa_document_field SET field_key=?, field_value=?, source='oa_detail', fetched_at=? WHERE id=?`)
      .run(key, value, ts, cur.id);
    return { updated: true };
  }
  db.prepare(`INSERT INTO oa_document_field (oa_id, field_name, field_key, field_value, is_manual, source, fetched_at)
    VALUES (?,?,?,?,0,'oa_detail',?)`).run(oaId, label, key, value, ts);
  return { created: true };
}

/**
 * 补抓借款单收款信息
 * @param {{apply?:boolean, onlyPending?:boolean, force?:boolean, fdIds?:string[], limit?:number, operator?:string}} opt
 */
async function fill(opt = {}) {
  const apply = opt.apply === true;
  const db = dbm.open(cfg(), { write: apply });
  let list;
  try { list = targets(db, opt); }
  catch (e) { try { db.close(); } catch (e2) { /* ignore */ } throw e; }
  if (!list.length) {
    try { db.close(); } catch (e) { /* ignore */ }
    return { ok: true, version: VERSION, apply, total: 0, results: [], message: '没有需要补抓的借款单（都有收款信息或没有符合条件的单据）' };
  }

  const map = labelMap();
  const results = [];
  let send; let ws;
  try {
    const c = await cdpPage(); send = c.send; ws = c.ws;
  } catch (e) {
    try { db.close(); } catch (e2) { /* ignore */ }
    throw e;
  }

  try {
    for (let s = 0; s < list.length; s += BATCH) {
      const chunk = list.slice(s, s + BATCH);
      const expr = `(${IN_PAGE_PAYEE.toString()})(${JSON.stringify(chunk.map(x => x.fd_id))})`;
      let res;
      try {
        res = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: 180000 });
      } catch (e) {
        for (const d of chunk) results.push({ oaId: d.id, docNo: d.doc_no, ok: false, error: '批执行失败：' + e.message });
        continue;
      }
      const raw = res && res.result && res.result.value;
      let arr = [];
      try { arr = JSON.parse(raw); } catch (e) { /* 坏包当空 */ }
      const byFd = {};
      for (const x of arr) if (x && x.fd) byFd[x.fd] = x;

      for (const d of chunk) {
        const v = byFd[d.fd_id];
        if (!v || v.error) { results.push({ oaId: d.id, docNo: d.doc_no, ok: false, error: v ? v.error : '现查无返回' }); continue; }
        const rows = v.rows || [];
        results.push({
          oaId: d.id, docNo: v.docNo || d.doc_no, status: d.processing_status, ok: true,
          rows: rows.map(r => ({ row: r.row, company: r.company, person: r.person, amount: r.amount, bank: r.bank })),
          empty: rows.length === 0,
        });
      }
    }
  } finally {
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
  }

  const picked = results.filter(r => r.ok && r.rows && r.rows.length);
  // 查过但 OA 里是空的：也记一条 receipt_rows='[]' 当「已查」标记（7 天冷却，见 targets 注释）。
  const empties = results.filter(r => r.ok && r.rows && r.rows.length === 0);
  const touched = picked.concat(empties);
  let written = 0;
  if (apply && touched.length) {
    withWriteTx(d => {
      const ts = now();
      for (const p of picked) {
        for (const r of p.rows) {
          const suffix = r.row === 0 ? '' : `[${r.row + 1}]`;
          for (const [k, label, key] of LABELS) {
            const val = String(r[k] || '').trim();
            if (!val) continue;
            const w = putField(d, p.oaId, label + suffix, map[label] || key, val, ts);
            if (w.created || w.updated) written++;
          }
        }
        const w = putField(d, p.oaId, '收款信息', map['收款信息'] || 'receipt_rows', JSON.stringify(p.rows), ts);
        if (w.created || w.updated) written++;
      }
      for (const p of empties) {
        const w = putField(d, p.oaId, '收款信息', map['收款信息'] || 'receipt_rows', '[]', ts);
        if (w.created || w.updated) written++;
      }
      logOperation(d, {
        operationType: 'loan_payee_fill', objectType: 'oa_document_field',
        objectId: touched.map(p => p.docNo).join(',').slice(0, 200),
        before: null,
        after: { version: VERSION, apply, docs: picked.map(p => ({ docNo: p.docNo, company: (p.rows[0] || {}).company })), emptyDocs: empties.map(p => p.docNo) },
        operator: opt.operator || 'web',
      });
    });
  }
  try { db.close(); } catch (e) { /* ignore */ }

  const emptyN = results.filter(r => r.ok && r.empty).length;
  const failN = results.filter(r => !r.ok).length;
  return {
    ok: failN === 0, version: VERSION, apply,
    total: results.length, hit: picked.length, empty: emptyN, failed: failN,
    written, results,
    message: `借款单收款信息：命中 ${picked.length} 单${emptyN ? `、收款信息为空 ${emptyN} 单` : ''}${failN ? `、失败 ${failN} 单` : ''}`
      + (apply ? `，已写字段 ${written} 行` : '（预览，未写库）'),
  };
}

module.exports = { fill, targets, VERSION, _internal: { labelMap, putField } };
