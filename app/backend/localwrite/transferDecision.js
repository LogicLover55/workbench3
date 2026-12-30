'use strict';
/**
 * 待判单据 · 行级处置写入（P10 §2.3 第二层）
 *
 * 职责边界：只写 v3_transfer_doc_decision，不碰 P3 只读移植层、不碰 transferCandidates
 * 原有生成逻辑，也不碰 build_transfer_candidates.js。查询层（queries/transferDocs.js）
 * 读这张表时按 (doc_key,row_index) 取最新一条决定，覆盖 classifyName() 的自动判定结果——
 * 人工判断优先于系统推断，这个优先级关系和 P9 §2.2 的 override 压制 confidence 是同一个
 * 思路，不是本次新发明的规则。
 *
 * 默认 dry-run，body.apply===true 才真正落库——与本地写模块的既有规范一致。
 */
const { withWriteTx, logOperation, now, err } = require('./_core');

const VALID_ACTIONS = new Set(['board', 'transfer', 'ignore']);

/**
 * POST /api/transfer/docs/decide
 * body: { apply, items: [{ docKey, rowIndex, rowName?, action, boardKey?, note? }] }
 * 一次可以提交多条（同一张单据的多行，或跨单据），全部在同一个写事务里落库，
 * 任一条校验失败就整体不落库（避免"部分生效、部分没生效"的半成品状态）。
 */
function decide({ body } = {}) {
  const b = body || {};
  // 2026-12-06 前端待判单据 UI：表单型确认框（_page.js#needForm）只能发扁平单条 body
  // （{docKey,rowIndex,rowName,action,boardKey,note}），不是这里原生的 items[] 批量形状——
  // 两者是同一个处置动作的不同入参形式，这里做一次归一化，不改变 items[] 批量调用方式。
  const items = Array.isArray(b.items) ? b.items
    : (b.docKey != null ? [{ docKey: b.docKey, rowIndex: b.rowIndex, rowName: b.rowName, action: b.action, boardKey: b.boardKey, note: b.note }] : []);
  if (!items.length) throw err('PARAM_INVALID', '缺少 items（待处置的行清单）');

  const checked = items.map((it, i) => {
    const docKey = String(it.docKey || '').trim();
    const rowIndex = Number(it.rowIndex);
    const action = String(it.action || '').trim();
    if (!docKey) throw err('PARAM_INVALID', `第 ${i + 1} 条缺少 docKey`);
    if (!Number.isInteger(rowIndex) || rowIndex < 0) throw err('PARAM_INVALID', `第 ${i + 1} 条 rowIndex 非法：${it.rowIndex}`);
    if (!VALID_ACTIONS.has(action)) throw err('PARAM_INVALID', `第 ${i + 1} 条 action 必须是 board/transfer/ignore 之一，实际：${action}`);
    if (action === 'board' && !String(it.boardKey || '').trim()) throw err('PARAM_INVALID', `第 ${i + 1} 条 action=board 时必须给 boardKey`);
    return {
      docKey, rowIndex, action,
      rowName: it.rowName ? String(it.rowName) : null,
      boardKey: action === 'board' ? String(it.boardKey).trim() : null,
      note: it.note ? String(it.note) : null,
    };
  });

  if (b.apply !== true) {
    return {
      apply: false,
      hint: `预览：没有写入，预览 ${checked.length} 条处置。`,
      preview: checked,
    };
  }

  const at = now();
  const saved = withWriteTx(db => {
    const ins = db.prepare(`INSERT INTO v3_transfer_doc_decision
      (doc_key,row_index,row_name,action,board_key,note,operator,decided_at)
      VALUES (?,?,?,?,?,?,?,?)`);
    const out = [];
    for (const it of checked) {
      const r = ins.run(it.docKey, it.rowIndex, it.rowName, it.action, it.boardKey, it.note, 'web', at);
      out.push({ id: r.lastInsertRowid, ...it });
    }
    logOperation(db, {
      operationType: 'transfer_doc_decide', objectType: 'transfer_doc_decision', objectId: 'batch',
      before: null, after: { count: out.length, items: checked, at },
    });
    return out;
  });

  return {
    apply: true, saved: saved.length,
    hint: `已处置 ${saved.length} 条，查询层下次读取待判单据时会自动按最新判定覆盖。`,
    items: saved,
  };
}

/**
 * 读取 (doc_key,row_index) -> 最新决定的映射，供 queries/transferDocs.js 消费。
 * 只读，不走写连接——由调用方传入只读 db 连接（和 withTransferReserveDb 同一个模式）。
 */
function latestDecisions(db) {
  const rows = db.prepare(`SELECT doc_key, row_index, action, board_key, note, decided_at
    FROM v3_transfer_doc_decision ORDER BY decided_at ASC`).all();
  const map = new Map();
  for (const r of rows) map.set(`${r.doc_key}#${r.row_index}`, r); // 后面的覆盖前面的，保留“最新”
  return map;
}

module.exports = { decide, latestDecisions, VALID_ACTIONS };
