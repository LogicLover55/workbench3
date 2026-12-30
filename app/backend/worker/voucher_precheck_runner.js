'use strict';
/**
 * 凭证预演沙箱执行器（2026-12-18 新建）
 *
 * 由 worker/jobs.js#runVoucherPrecheck 以「孙进程」方式拉起，**环境变量 WB3_DB 已由父进程
 * 指向克隆库**（app/db/preview_sandbox.db），因此本进程里 localwrite/_core 的 withWriteTx、
 * 只读运行时 support/db 全部落在沙箱库上，不会碰 live.db。
 *
 * 为什么必须再起一层子进程：bin/job-runner.js 继承的是服务主进程的 WB3_DB（未设=live），
 * 而 WB3_DB 是在 require repo/db 时按进程读取的，进程内改 process.env 对已缓存的 cfg/runtime
 * 不可靠；换进程注入是唯一干净的做法（交接文档 §2① 已实测）。
 *
 * 每处理完一单立刻用 fs.writeSync(1, …) 输出一行 JSON（NDJSON），父进程即使超时强杀，
 * 也能拿到已完成部分的结果。调用入口与真实「生成凭证草稿」完全一致：
 *   generateDrafts({ body: { oaIds: [id], apply: true, autoDeduction: false } })
 *   - apply:true          才会走 validateLines + 落库（只推演覆盖不到校验/写库阶段）
 *   - autoDeduction:false 绝不真实写易税
 */
const fs = require('node:fs');

const IDS = String(process.env.WB3_PRECHECK_IDS || '')
  .split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);

function emit(obj) {
  try { fs.writeSync(1, JSON.stringify(obj) + '\n'); } catch (_) { /* 父进程已关闭管道 */ }
}

/** 环境类错误：NCC 会话/接口不可用、不在内网 —— 不算单据问题，归为 envSkipped */
const ENV_CODES = new Set(['NCC_SESSION', 'NCC_API', 'NCC_UNAVAILABLE', 'OFFLINE_REQUIRED', 'AUX_SESSION_STALE']);
function isEnvIssue(code, message) {
  if (ENV_CODES.has(String(code || ''))) return true;
  const m = String(message || '');
  // validateLines 会把 NCC 现查失败折进 aux_missing 的文案里（「辅助核算不可用：…（NCC 接口报错）」），
  // 所以除了错误码还要认文案：这是环境不可用，不是单据本身有问题。
  return /NCC\s*会话|会话(已)?过期|未连接?内网|不在内网|OFFLINE_REQUIRED|ECONNREFUSED|ETIMEDOUT|ETIMEOUT|socket hang up|NCC\s*接口报错|NCC_API|NCC_SESSION|NCC\s*现查进程失败|现查未返回结果/i.test(m);
}

(async () => {
  if (!IDS.length) { emit({ type: 'done', count: 0 }); return; }
  const { generateDrafts } = require('../localwrite/voucher_generate');

  for (const id of IDS) {
    const t0 = Date.now();
    try {
      const out = await generateDrafts({ body: { oaIds: [id], apply: true, autoDeduction: false } });
      const drafts = Array.isArray(out && out.drafts) ? out.drafts : [];
      const ms = Date.now() - t0;

      // validateLines 的阻断不会中止落库（草稿照落、validation_json 记下 blockers），
      // 但这类草稿写入 NCC 时会被拦，属于预演要提前暴露的问题 → 记为 blocked(stage=validate)。
      const blockers = [];
      const seen = new Set();
      for (const d of drafts) {
        const v = d && d.validation;
        for (const b of ((v && v.blockers) || [])) {
          const code = (b && b.code) || 'validation_failed';
          const message = (b && b.message) || code;
          const key = code + '|' + message;
          if (seen.has(key)) continue;
          seen.add(key);
          blockers.push({ code, message });
        }
      }
      if (blockers.length) {
        const envOnly = blockers.every(b => isEnvIssue(b.code, b.message));
        const first = blockers[0];
        emit({
          type: envOnly ? 'envSkipped' : 'blocked', id, stage: 'validate',
          code: first.code, message: blockers.map(b => b.message).join('；').slice(0, 400),
          blockers: blockers.map(b => ({ code: b.code, message: String(b.message).slice(0, 300) })),
          drafts: drafts.length, ms,
        });
      } else {
        emit({ type: 'ok', id, drafts: drafts.length, ms });
      }
    } catch (e) {
      const ms = Date.now() - t0;
      const code = (e && e.code) || 'ERROR';
      const message = String((e && e.message) || e);
      const extraBlockers = Array.isArray(e && e.blockers)
        ? e.blockers.map(b => ({ code: (b && b.code) || code, message: String((b && b.message) || b).slice(0, 300) }))
        : null;
      // 2026-12-18：needChoice（选成本科目 / 填上交公司管理费比例）不是单据数据问题，
      //   是生成时用户补一步输入即可 —— 单独归 needInput，不计入阻断。
      const nc = e && e.needChoice;
      const ncOk = nc && (nc.kind === 'input'
        ? !!(nc.input && nc.input.key)
        : (Array.isArray(nc.options) && nc.options.length > 0));
      if (ncOk) {
        emit({
          type: 'needInput', id, stage: 'generate',
          code: nc.kind === 'input' ? 'input_required' : 'subject_choice_required',
          message: (nc.kind === 'input' ? String(nc.title || message) : message).slice(0, 300),
          needChoice: { kind: nc.kind === 'input' ? 'input' : 'options', title: String(nc.title || '') },
          ms,
        });
      } else if (isEnvIssue(code, message) || (extraBlockers && extraBlockers.length && extraBlockers.every(b => isEnvIssue(b.code, b.message)))) {
        emit({ type: 'envSkipped', id, stage: 'generate', code, message: message.slice(0, 400), ms });
      } else {
        emit({ type: 'blocked', id, stage: 'generate', code, message: message.slice(0, 400), blockers: extraBlockers, ms });
      }
    }
  }
  emit({ type: 'done', count: IDS.length });
})().catch(e => {
  emit({ type: 'fatal', message: String((e && e.message) || e).slice(0, 500) });
  process.exitCode = 1;
});
