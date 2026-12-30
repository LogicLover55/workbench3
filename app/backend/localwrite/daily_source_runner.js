'use strict';
/**
 * 单源抓取子进程入口（2026-12-09 新增，供 syncDaily.daily 三源并行）
 *
 * 用法：node backend/localwrite/daily_source_runner.js <oa|yishui|ncc> [year]
 *
 * 约定：
 *   - stdout 只输出一行 `##WB3_JSON##{ok,result|error}`，父进程按最后一个标记取。
 *   - 其余输出（业务日志 / 告警）一律走 stderr，不污染结果通道。
 *   - 退出码恒为 0：业务失败通过 error 字段回传，避免父进程把"业务报错"误判成"进程崩了"。
 *     （进程真崩了会没有标记行，父进程照样能识别。）
 */
const { runSource } = require('./syncDaily');

const MARK = '##WB3_JSON##';
const name = String(process.argv[2] || '').toLowerCase();
const yearArg = process.argv[3] ? Number(process.argv[3]) : undefined;
const year = Number.isFinite(yearArg) ? yearArg : undefined;
// 2026-12-21：OA 少翻页参数（环境变量，见 syncDaily.js#spawnSourceAsync）
const since = process.env.WB3_OA_SINCE || null;
const incremental = process.env.WB3_OA_INCR === '1';

function emit(obj) {
  process.stdout.write(`\n${MARK}${JSON.stringify(obj)}\n`);
}

(async () => {
  try {
    const result = await runSource(name, { year, since, incremental });
    emit({ ok: true, result });
  } catch (e) {
    emit({
      ok: false,
      error: {
        code: (e && e.code) || 'SYNC_FAILED',
        message: String((e && e.message) || e),
        blockers: (e && e.blockers) || null,
      },
    });
  }
})();
