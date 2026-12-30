'use strict';
// 外部写网关的 P1 同步闸门（P3 的 2.1 同 URL 写接口仍经此 403）。并行期一律拒绝/演练，绝不真正调用外部系统。
// P5 完整网关（outbox/租约/状态机/回读/补偿/节流）在 backend/gateway/index.js#createGateway；本文件不投递 live。
const crypto = require('crypto');

class ExternalWriteDenied extends Error {
  constructor(msg) { super(msg); this.name = 'ExternalWriteDenied'; this.status = 403; }
}

function hashRequest(target, action, payload) {
  return crypto.createHash('sha256').update(JSON.stringify([target, action, payload])).digest('hex');
}

/**
 * @param {object} cfg 已校验配置
 * @param {{target:'ncc'|'yishui'|'oa', action:string, objectType:string, objectId:string, payload:object}} req
 * @param {{record?:(row)=>void}} [opts]
 */
function submit(cfg, req, opts = {}) {
  const { target, action, objectType, objectId, payload } = req;
  if (!['ncc', 'yishui', 'oa'].includes(target)) throw new Error(`未知外部系统 ${target}`);
  const ew = cfg.app.externalWrite;
  const request_hash = hashRequest(target, action, payload);
  const row = { target, action, object_type: objectType, object_id: String(objectId), request_hash, request_json: JSON.stringify(payload) };
  if (!ew.enabled) {
    // 2026-12-03：这条只在 externalWrite.enabled=false 时出现。原文案"并行期写权归 ${owner}"
    // 在 owner 已改成 3.0 之后会变成"并行期写权归 3.0"，语义相反，改为如实描述开关状态。
    const reason = '外部写已关闭（app.externalWrite.enabled=false）';
    if (ew.mode === 'dry-run') {
      opts.record && opts.record({ ...row, mode: 'dry-run', status: 'dry-run', reason });
      return { ok: false, dryRun: true, request_hash, reason };
    }
    opts.record && opts.record({ ...row, mode: 'dry-run', status: 'rejected', reason });
    throw new ExternalWriteDenied(reason);
  }
  // 本同步闸门永不投递 live：live 只经 backend/gateway/index.js（P5，带 outbox/状态机/回读），
  // 即使配置已是 enabled=true + mode=live（2026-12-02 起），这里也不放行——避免出现第二条写入通道。
  throw new ExternalWriteDenied('同步闸门不投递 live 外部写（live 只经 P5 网关 backend/gateway）');
}

/**
 * 本地库写闸门（P3）：并行期 2.1 业务表的写权归 8686，3.0 一律不写（dry-run，不记账、不落库）。
 * @param {object} cfg
 * @param {{target?:string, action:string, objectType:string, objectId:string, payload:object}} req
 */
/** 未登记在 localwrite 的"本地库写"路径的兜底：不是写权限被关，而是 3.0 还没有这个动作的实现 */
function submitLocal(cfg, req) {
  const { action, objectType, objectId, payload } = req;
  const request_hash = hashRequest('wb', action, payload);
  return {
    ok: false, dryRun: true, target: 'wb', request_hash,
    object: { type: objectType, id: String(objectId) },
    reason: '该本地操作尚未登记，本次没有执行任何写入',
  };
}

module.exports = { submit, submitLocal, hashRequest, ExternalWriteDenied };
