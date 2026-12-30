// 共用详情（2026-12-25 按流程类型差异化）：
//   所有 OA 单据详情最上方都先给「主要信息」（DocInfo，字段表按流程类型来自 config/rules/oa-flow-layout.json）；
//   账务类流程再给 凭证草稿 + 全链路（处理进度/阻断/三方对比/凭证明细）；
//   非账务类流程（合同评审/经办人甲/其他，不走账不开票）只显示主要信息 + OA 表单主要字段，不再显示凭证草稿/挂票/进度。
//   其他对象显示字段。
import { pick } from '../lib/pick.js';
import { yuan, dateText } from '../lib/format.js';
import { app } from '../stores/app.js';

export const oaIdOf = r => pick(r, 'oaId', 'oa_id') ?? (r && r.objectType === 'oa' ? r.objectId : null);

const isDocumentFlow = r => {
  const types = (app.labels && app.labels.oaLayout && app.labels.oaLayout.documentTypes) || [];
  return types.includes(pick(r, 'processType', 'process_type'));
};

export const docDetail = {
  title: r => pick(r, 'title') || pick(r, 'docNo', 'doc_no') || '',
  code: r => pick(r, 'docNo', 'doc_no') || '',
  meta: r => [pick(r, 'applicant'), dateText(pick(r, 'completedAt', 'completed_at', 'month'), 10), pick(r, 'amountCents', 'amount_cents') != null ? '¥ ' + yuan(pick(r, 'amountCents', 'amount_cents')) : null],
  sections: r => {
    const id = oaIdOf(r);
    if (id == null) return [{ type: 'kv', title: '字段', data: r }];
    const info = { type: 'docInfo', oaId: id };
    if (isDocumentFlow(r)) return [info];
    // 2026-12-08：凭证草稿放最前 —— 用户反馈「生成完草稿在详情里看不到，得切到 NCC 凭证页签找」。
    //   chain 只返回真实 NCC 凭证（v3_oa_voucher_relation_active），不含 voucher_draft；
    //   这里单独挂草稿区块（/api/vouchers/drafts?oaId=），打开详情第一眼就能看到有没有草稿、能不能写。
    return [info, { type: 'drafts', title: '凭证草稿', oaId: id }, { type: 'chain', oaId: id }];
  },
};
