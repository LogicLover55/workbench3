'use strict';
/**
 * 计划任务执行器注册表（2026-12-07 新建）
 *
 * 原则：这里**只做编排，不重写任何业务逻辑**。
 *   - 同步   → 直接调 localwrite/syncDaily.js#daily（与前端「立即同步」同一条路径、同一份代码）
 *   - 余额   → 直接调 localwrite/balance.js#refreshBalances
 *   - 备份   → VACUUM INTO（此前只有注释提到，无实现，本次补上）
 *
 * 未实现的任务如实返回 skipped，不假装执行 —— weekly_consistency / daily_attach_scan /
 * daily_attach_ocr 在 3.0 没有对应实现（交接文档：附件扫描与 OCR 属未落地能力），
 * 若无声明地"跑一下"，只会让 job_run 里出现假的 ok，比没有更糟。
 *
 * 被 bin/job-runner.js 以子进程方式调用，一次一个 job，跑完即退出。
 * 为什么走子进程：syncDaily 内部大量 spawnSync（OA 抓取约 80 秒），会阻塞事件循环；
 * 放在主调度进程里会把健康端口一起卡死，进而被保活脚本误判为已挂。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const dbm = require('../repo/db');
const { defaultBook } = require('../domain/rules/bookScope');

const BACKUP_KEEP_DAYS = 14;

const pad = n => String(n).padStart(2, '0');

/** 上月 'YYYY-MM'（monthly_balance 在 1 日 09:00 执行，必须取上月，不能取当月） */
function lastMonthPeriod(base = new Date()) {
  const d = new Date(base.getTime());
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/**
 * 每日同步（2026-12-20 阶段 0 · A1/A2 改造）
 *
 * 结果四态（见 worker/syncOutcome.js）：
 *   ok       全部源成功
 *   partial  有源成功、有源失败 —— 不显示全绿，但今天不再重跑
 *   blocked  一个源都没跑起来且全是环境未就绪（Chrome 未开 / 未连内网）→ 不算失败、不自动重试，
 *            健康栏显示原因 +「我已就绪，立即重试」；之前这种日子每 30 秒失败一次，一天 479 条
 *   failed   真失败（daily 抛错且不是环境问题）→ 由调度器按退避重试
 * detail 里附带 dangling（悬挂写入清单条数），首页红点用。
 */
async function runDailySync(cfg) {
  const syncDaily = require('../localwrite/syncDaily');
  const { classifyOutcome, classifyThrown } = require('./syncOutcome');
  const results = {};
  const collectResults = (out) => {
    for (const [k, v] of Object.entries(out.results || {})) {
      results[k] = { ms: v && v.ms != null ? v.ms : null };
      if (v && v.count != null) results[k].count = v.count;
      if (v && v.inserted != null) results[k].inserted = v.inserted;
      if (v && v.updated != null) results[k].updated = v.updated;
    }
  };
  let dangling = null;
  try {
    const db = dbm.open(cfg, { write: false });
    try {
      const d = require('../app/queries/writeDangling').dangling({ db });
      dangling = { count: d.count, ids: d.items.map(x => x.id).slice(0, 20) };
    } finally { db.close(); }
  } catch (e) { dangling = null; }

  let out;
  try {
    out = await syncDaily.daily({ body: { apply: true, sources: ['oa', 'yishui', 'ncc'] }, cfg });
  } catch (e) {
    const c = classifyThrown(e);
    if (!c.blocked) throw e;
    return {
      status: 'blocked',
      warn: null,
      detail: {
        blocked: true, env: c.env, notice: c.notice, reason: c.reason,
        errors: (c.errors || []).map(x => ({ message: String(x).slice(0, 300) })),
        skipped: [], results: {}, dangling, elapsedMs: 0,
      },
    };
  }
  collectResults(out);
  const o = classifyOutcome(out);
  return {
    status: o.status,
    warn: o.warn,
    detail: {
      sources: out.sources,
      elapsedMs: out.elapsedMs,
      results,
      errors: o.failed,
      skipped: o.skipped,
      blocked: o.status === 'blocked',
      env: o.env,
      notice: o.notice,
      dangling,
      recalc: out.recalc || null,
      recalcNote: out.recalcNote || null,
    },
  };
}

function runDailyBackup(cfg) {
  // 备份目录跟随数据库文件所在目录（cfg.root 是 app/，库在 ../data/live.db），
  // 保证备份与 live.db 同级，和既有手工作业习惯（data/live_backup_*.db）不脱节。
  const dbFile = path.resolve(cfg.root, process.env.WB3_DB || cfg.app.db);
  const dir = path.join(path.dirname(dbFile), 'backup');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const target = path.join(dir, `live_backup_${stamp}.db`);
  const db = dbm.open(cfg, { write: true });
  try {
    // VACUUM INTO 要求目标文件不存在；文件名带秒级时间戳，同秒重复才会撞，实际不可能
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  const sizeMB = Math.round((fs.statSync(target).size / 1048576) * 10) / 10;

  // 分级保留：超过 BACKUP_KEEP_DAYS 的整份备份删除（只删本目录下 live_backup_*.db，不动其它文件）
  const cutoff = Date.now() - BACKUP_KEEP_DAYS * 86400000;
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!/^live_backup_\d{8}_\d{6}\.db$/i.test(f)) continue;
    const fp = path.join(dir, f);
    try {
      if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); removed += 1; }
    } catch (_) { /* 单个文件删不掉不影响本次备份成功 */ }
  }

  return {
    status: 'ok',
    detail: {
      file: path.relative(path.dirname(dbFile), target).replace(/\\/g, '/'),
      sizeMB,
      removedOld: removed,
      keepDays: BACKUP_KEEP_DAYS,
    },
  };
}

/**
 * 同步收尾链（2026-12-09 P1 异步化）
 *
 * 由 localwrite/post_sync.submit() 以子进程方式拉起，**job_def 里没有这一行**，
 * 所以 scheduler 永远不会自动触发它（tick 只遍历 job_def）。
 * 结论由 post_sync.run 自己回写 job_run（它拿着 runId），这里只按 job-runner 协议转发。
 */
async function runPostSync() {
  const runId = Number(process.env.WB3_POST_SYNC_RUN_ID) || null;
  const out = await require('../localwrite/post_sync').run(runId);
  return {
    status: out.status || 'ok',
    warn: (out.detail && out.detail.warn) || null,
    detail: out.detail || null,
  };
}

async function runMonthlyBalance(cfg) {
  const balance = require('../localwrite/balance');
  const period = lastMonthPeriod();
  const out = await balance.refreshBalances({ body: { mode: 'balance', period } });
  const bad = (out.results || []).filter(r => !r.ok);
  return {
    status: 'ok',
    warn: bad.length ? `${bad.length} 个账簿未成功` : null,
    detail: {
      period: out.period || period,
      books: out.books || [],
      failed: bad.map(b => ({ book: b.book, error: String(b.error || '').slice(0, 300) })),
      totals: out.totals || null,
    },
  };
}

/**
 * 每周一致性检查（2026-12-09 实现）。
 *
 * 原则：**纯只读**。不写任何业务表，不连外部系统，不重复实现 statusModel 的派生逻辑
 * （异常派生归 statusModel/exceptions 管，这里只汇总存量）；结果全部落 job_run.detail_json。
 *
 * 五项检查都是「同一份数据里本该互相对得上却没对上」的硬断言，
 * 不做业务判断、不猜口径，发现即如实报数 + 前 20 条明细，供人工核对。
 */
async function runWeeklyConsistency(cfg) {
  const db = dbm.open(cfg, { write: false });
  try {
    const one = s => db.prepare(s).get();
    const all = s => db.prepare(s).all();
    const checks = [];
    const add = (key, label, count, sample, hint) => checks.push({ key, label, count, sample, hint });

    add('invoice_unlinked', '发票未挂单据/凭证',
      one(`SELECT COUNT(*) n FROM v3_invoice i
           WHERE NOT EXISTS (SELECT 1 FROM v3_oa_invoice_relation r WHERE r.invoice_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM v3_invoice_voucher_relation_active v WHERE v.invoice_id = i.id)`).n,
      all(`SELECT i.invoice_no, i.total_cents FROM v3_invoice i
           WHERE NOT EXISTS (SELECT 1 FROM v3_oa_invoice_relation r WHERE r.invoice_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM v3_invoice_voucher_relation_active v WHERE v.invoice_id = i.id)
           ORDER BY i.id DESC LIMIT 20`),
      '采集进来但既未挂 OA 单据也未挂凭证；确认是待处理还是漏处理');

    add('oa_need_invoice_missing', '需票单据但无发票',
      one(`SELECT COUNT(*) n FROM v3_oa_document d
           WHERE (d.needs_invoice_auto = 1 OR d.needs_invoice_final = 1)
             AND NOT EXISTS (SELECT 1 FROM v3_oa_invoice_relation r WHERE r.oa_id = d.id)`).n,
      all(`SELECT d.doc_no, d.title FROM v3_oa_document d
           WHERE (d.needs_invoice_auto = 1 OR d.needs_invoice_final = 1)
             AND NOT EXISTS (SELECT 1 FROM v3_oa_invoice_relation r WHERE r.oa_id = d.id)
           ORDER BY d.id DESC LIMIT 20`),
      '标了「需要发票」但库里没有关联票；检查是否尚未报销或关联丢失');

    const openByType = all(`SELECT exception_type, COUNT(*) n FROM v3_exception_item
                            WHERE status = 'open' GROUP BY exception_type ORDER BY n DESC`);
    add('exception_open', '未闭环异常',
      openByType.reduce((s, r) => s + r.n, 0),
      openByType,
      '异常中心 open 项按类型汇总；处理入口在「异常中心」页');

    add('draft_stale', '草稿积压 >7 天',
      one(`SELECT COUNT(*) n FROM v3_voucher_draft
           WHERE status = 'draft' AND updated_at < datetime('now','localtime','-7 days')`).n,
      all(`SELECT draft_no, period, total_debit_cents, updated_at FROM v3_voucher_draft
           WHERE status = 'draft' AND updated_at < datetime('now','localtime','-7 days')
           ORDER BY updated_at LIMIT 20`),
      '生成后一直未编辑未写入；确认是等业务确认还是被遗忘');

    add('voucher_vanished', 'NCC 侧已消失的凭证',
      one(`SELECT COUNT(*) n FROM ncc_voucher WHERE vanished_at IS NOT NULL`).n,
      all(`SELECT book, period, voucher_no, summary, vanished_at FROM ncc_voucher
           WHERE vanished_at IS NOT NULL ORDER BY vanished_at DESC LIMIT 20`),
      'NCC 里被删除的凭证（软标记）；检查本地是否仍有草稿或关系引用它');

    const total = checks.reduce((s, c) => s + c.count, 0);
    const hit = checks.filter(c => c.count > 0);
    return {
      status: 'ok',
      warn: total ? `${hit.length} 项需关注（共 ${total} 条）` : null,
      detail: {
        version: 'weekly-consistency-v1',
        at: new Date().toISOString(),
        total,
        summary: hit.map(c => ({ label: c.label, count: c.count })),
        checks,
      },
    };
  } finally {
    db.close();
  }
}

/** NCC 会话守护（2026-12-16）：会话 8h 过期是所有 NCC 动作 401 的根因，到期前自动重借。
 *
 *  阈值 6h（与 sourceHealth.NCC_WARN_HOURS 一致）：ageMin < 360 直接跳过不碰 Chrome；
 *  ≥360 或会话文件不存在/无 ts → 调 ops/ncc-session.refresh（与设置页「刷新 NCC 会话」同一实现）。
 *  重借失败（Chrome 没开 / NCC 未登录 / 不在内网）是常态，不算任务失败、不弹窗：
 *  置 skipped + detail.reason，健康条照常由 sourceHealth 提示会话过期。
 */
const NCC_KEEPALIVE_AFTER_MIN = 6 * 60;
async function runNccSessionKeepalive(cfg) {
  const sess = require('../ops/ncc-session');
  const before = sess.sessionInfo();
  if (before.exists && before.ageMin != null && before.ageMin < NCC_KEEPALIVE_AFTER_MIN) {
    return {
      status: 'skipped',
      detail: { refreshed: false, reason: `会话仍新鲜（${before.ageMin} 分钟 < ${NCC_KEEPALIVE_AFTER_MIN} 分钟），无需重借`, ageMin: before.ageMin },
    };
  }
  const defBook = defaultBook(cfg.books);
  if (!defBook) return { status: 'skipped', detail: { refreshed: false, reason: '没有启用的默认账簿' } };
  const r = await sess.refresh({ book: defBook, timeoutMs: 30000 });
  const after = r.info || sess.sessionInfo();
  if (!r.ok) {
    return {
      status: 'skipped',
      detail: {
        refreshed: false, ok: false, book: r.book || defBook, ms: r.ms != null ? r.ms : null,
        ageMinBefore: before.ageMin != null ? before.ageMin : null,
        reason: `重借未成功（Chrome/NCC 会话不在线属常态）：${String(r.log || r.reason || '').slice(0, 300)}`,
      },
    };
  }
  return {
    status: 'ok',
    detail: {
      refreshed: true, book: r.book || defBook, ms: r.ms != null ? r.ms : null,
      ageMinBefore: before.ageMin != null ? before.ageMin : null,
      ageMinAfter: after.ageMin != null ? after.ageMin : null,
    },
  };
}

/* ------------------------------------------------------------------------- *
 * 凭证预演（2026-12-18 新增）：在克隆库上把「待生成凭证」逐单跑一遍真实生成入口
 *
 * 目的：把「点生成按钮才发现阻断」提前到定时任务里暴露 —— 用与前端点「生成凭证草稿」
 * 完全相同的入口 generateDrafts({apply:true, autoDeduction:false})，在 VACUUM INTO 出来的
 * 沙箱库上逐单跑，把只会在校验/落库阶段出现的问题（科目 PK、辅助档案、只读层拒绝…）
 * 提前抓出来，结论写 job_alerts 供工作台常驻横幅提示。
 *
 * 隔离要点：job-runner 子进程继承的是服务主进程的 WB3_DB（未设=live），所以在 job 内部
 * 再 spawn 一个孙进程（voucher_precheck_runner.js）并通过 env 注入 WB3_DB=沙箱库相对路径；
 * localwrite/_core.js 的 withWriteTx 与只读运行时都按 process.env.WB3_DB 解析路径。
 * ------------------------------------------------------------------------- */
const PRECHECK_MAX_DOCS = 50;            // 单轮最多处理的单据数（防 NCC 现查把一轮拖死）
const PRECHECK_TIMEOUT_MS = 180 * 1000;  // 孙进程整体上限（2~3 分钟）
const PRECHECK_SANDBOX_REL = 'db/preview_sandbox.db';

const precheckNow = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const precheckYmd = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const sandboxFiles = abs => [abs, abs + '-wal', abs + '-shm', abs + '-journal'];
function rmQuiet(files) { for (const f of files) { try { fs.unlinkSync(f); } catch (_) { /* 不存在或占用 */ } } }

/** 预演结论签名：只由「哪些单、什么阶段、什么原因」决定，用来让提醒 id 随结论变化 */
function precheckAlertSig(detail) {
  const norm = list => (list || []).map(x => ({
    id: Number(x.id) || 0,
    stage: x.stage || '',
    code: x.code || '',
    message: String(x.message || '').replace(/\s+/g, ' ').slice(0, 120),
  })).sort((a, b) => a.id - b.id || String(a.stage).localeCompare(String(b.stage)) || String(a.code).localeCompare(String(b.code)));
  const raw = JSON.stringify({
    blocked: norm(detail.blocked),
    needInput: norm(detail.needInput),
    envSkipped: norm(detail.envSkipped),
    incomplete: norm(detail.incomplete),
    remaining: detail.remaining || 0,
  });
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
}

/** 起孙进程跑沙箱预演，逐行解析 NDJSON；超时强杀并返回已拿到的部分结果 */
function runPrecheckChild(cfg, ids, timeoutMs) {
  return new Promise((resolve) => {
    const script = path.join(cfg.root, 'backend', 'worker', 'voucher_precheck_runner.js');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
      cwd: cfg.root,
      env: { ...process.env, WB3_DB: PRECHECK_SANDBOX_REL.replace(/\\/g, '/'), WB3_PRECHECK_IDS: ids.join(',') },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lines = [];
    let buf = '';
    let err = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const ln = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!ln) continue;
        try { lines.push(JSON.parse(ln)); } catch (_) { /* 非 JSON 输出忽略 */ }
      }
    });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    const killer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (_) { /* 已退出 */ }
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(killer);
      resolve({ lines, code: -1, stderr: String(e.message || e), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      const tail = buf.trim();
      if (tail) { try { lines.push(JSON.parse(tail)); } catch (_) { /* ignore */ } }
      resolve({ lines, code, stderr: err, timedOut });
    });
  });
}

/** 仅预演需要生成草稿的单据。凭证待办组还包含已有草稿、等待录入的单据。 */
function pendingVoucherDocs(db, cfg) {
  const status = cfg.rules.status;
  const [state, action] = status.flow.voucherAbsent;
  return db.prepare(`SELECT id, doc_no FROM v3_oa_document
    WHERE business_scope=? AND processing_status=? AND next_action=?
    ORDER BY id`).all(status.inScopeCode, state, action);
}

async function runVoucherPrecheck(cfg) {
  const t0 = Date.now();
  const sandboxAbs = path.join(cfg.root, PRECHECK_SANDBOX_REL);
  const detail = { total: 0, ok: 0, blocked: [], needInput: [], envSkipped: [], incomplete: [], ms: 0 };
  rmQuiet(sandboxFiles(sandboxAbs));

  // 1) 只读取待生成单据 + 2) VACUUM INTO 克隆到沙箱库（读锁短暂，失败只告警不硬失败）
  let docs = [];
  let db = null;
  try {
    db = dbm.open(cfg, { write: false });
    docs = pendingVoucherDocs(db, cfg);
    try {
      db.exec(`VACUUM INTO '${sandboxAbs.replace(/'/g, "''")}'`);
    } catch (e) {
      rmQuiet(sandboxFiles(sandboxAbs));
      detail.error = 'sandbox_clone_failed';
      detail.message = String((e && e.message) || e).slice(0, 300);
      detail.ms = Date.now() - t0;
      return { status: 'ok', warn: `凭证预演：沙箱库克隆失败（源库正忙或不可读），本轮跳过：${detail.message.slice(0, 120)}`, detail };
    }
  } catch (e) {
    rmQuiet(sandboxFiles(sandboxAbs));
    detail.error = 'read_pending_failed';
    detail.message = String((e && e.message) || e).slice(0, 300);
    detail.ms = Date.now() - t0;
    return { status: 'failed', warn: `凭证预演：读取待生成单据失败：${detail.message.slice(0, 120)}`, detail };
  } finally {
    try { if (db) db.close(); } catch (_) { /* ignore */ }
  }

  const picked = docs.slice(0, PRECHECK_MAX_DOCS);
  const remaining = docs.length - picked.length;
  detail.total = picked.length;
  if (remaining > 0) detail.remaining = remaining;
  if (!picked.length) {
    rmQuiet(sandboxFiles(sandboxAbs));
    detail.ms = Date.now() - t0;
    // 已无待生成单据：撤掉当天旧提醒（此前可能因阻断/环境跳过挂着），避免横幅长期过期
    const alertPrefix = `voucher-precheck-${precheckYmd()}`;
    try { require('./alerts').replaceByPrefix(alertPrefix, null); } catch (_) { /* 忽略 */ }
    return { status: 'ok', detail: { ...detail, selfAlert: true, alertId: null, alertPrefix } };
  }

  // 3) 孙进程注入 WB3_DB=沙箱库，逐单调用真实生成入口
  let res;
  try {
    res = await runPrecheckChild(cfg, picked.map(d => Number(d.id)), PRECHECK_TIMEOUT_MS);
  } finally {
    rmQuiet(sandboxFiles(sandboxAbs));   // 跑完（含超时/异常）删沙箱库及 -wal/-shm
  }

  const docNoOf = new Map(picked.map(d => [Number(d.id), d.doc_no]));
  const doneIds = new Set();
  for (const r of res.lines || []) {
    if (!r || !r.type) continue;
    const id = Number(r.id);
    if (r.type === 'ok') { detail.ok += 1; doneIds.add(id); continue; }
    if (r.type === 'blocked') {
      detail.blocked.push({
        id, docNo: docNoOf.get(id) || null, stage: r.stage || null,
        code: r.code || 'blocked', message: String(r.message || r.code || '').slice(0, 400),
        blockers: Array.isArray(r.blockers) && r.blockers.length ? r.blockers.slice(0, 8) : undefined,
      });
      doneIds.add(id); continue;
    }
    if (r.type === 'needInput') {
      detail.needInput.push({
        id, docNo: docNoOf.get(id) || null, stage: r.stage || null,
        code: r.code || 'need_input', message: String(r.message || r.code || '').slice(0, 300),
        needChoice: r.needChoice || undefined,
      });
      doneIds.add(id); continue;
    }
    if (r.type === 'envSkipped') {
      detail.envSkipped.push({
        id, docNo: docNoOf.get(id) || null, stage: r.stage || null,
        code: r.code || 'NCC_ENV', message: String(r.message || '').slice(0, 300),
      });
      doneIds.add(id); continue;
    }
  }
  for (const d of picked) {
    const id = Number(d.id);
    if (doneIds.has(id)) continue;
    detail.incomplete.push({
      id, docNo: d.doc_no,
      code: res.timedOut ? 'TIMEOUT' : 'CHILD_EXIT',
      message: res.timedOut ? `预演超时（>${Math.round(PRECHECK_TIMEOUT_MS / 1000)}s）未跑到` : `子进程异常退出（exit=${res.code}）未跑到`,
    });
  }
  if (res.timedOut) detail.timedOut = true;
  if (res.code && res.code !== 0 && !res.timedOut) detail.childStderr = String(res.stderr || '').slice(-500);

  const blockedN = detail.blocked.length;
  const needN = detail.needInput.length;
  const envN = detail.envSkipped.length;
  const incN = detail.incomplete.length;
  detail.ms = Date.now() - t0;

  // 4) 结论文案（前 3 条阻断带原因，其余见详情）
  const briefOne = b => {
    const first = String(b.message || b.code || '').replace(/\s+/g, ' ').split(/[；;]/)[0].trim();
    const short = first.length > 34 ? first.slice(0, 34) + '…' : first;
    return `${b.docNo || ('#' + b.id)}（${short}）`;
  };
  const parts = [`可生成 ${detail.ok} 张`];
  if (blockedN) parts.push(`阻断 ${blockedN} 张：${detail.blocked.slice(0, 3).map(briefOne).join('；')}${blockedN > 3 ? `；其余 ${blockedN - 3} 张见详情` : ''}`);
  if (needN) parts.push(`待补输入 ${needN} 张：${detail.needInput.slice(0, 3).map(briefOne).join('；')}${needN > 3 ? `；其余 ${needN - 3} 张见详情` : ''}`);
  if (envN) parts.push(`${envN} 张因环境跳过（NCC 未就绪）`);
  if (incN) parts.push(`${incN} 张未跑完${res.timedOut ? '（超时）' : ''}`);
  if (remaining > 0) parts.push(`另 ${remaining} 张留待下一轮`);
  const message = `凭证预演：${parts.join('，')}`.slice(0, 400);

  // job_run.status 有 CHECK 约束（running/ok/failed/skipped），沿用 daily_sync 的既有习惯：
  // 「跑完了但有阻断/跳过」记 ok + warn 文案，结论分级由 job_alerts 的 level 表达。
  const status = 'ok';
  const warn = (blockedN || needN || envN || incN) ? message : null;

  // 5) 落工作台提醒（2026-12-18 修复遗留风险）：
  //    当天只保留最新一条（按前缀替换），id 带结论签名：
  //    - 同日重跑结论没变 → 同 id → 前端点过「知道了」不会重复弹；
  //    - 结论变了（新阻断/阻断消除/连上内网后环境跳过消失）→ 新 id → 重新弹出；
  //    - 全部通过 → 撤掉当天旧提醒，不再挂着过期的「环境跳过/阻断」。
  const alertPrefix = `voucher-precheck-${precheckYmd()}`;
  let alertId = null;
  try {
    const alerts = require('./alerts');
    if (blockedN || needN || envN || incN) {
      alertId = `${alertPrefix}-${precheckAlertSig(detail)}`;
      alerts.replaceByPrefix(alertPrefix, {
        id: alertId,
        at: precheckNow(),
        jobKey: 'voucher_precheck',
        label: '凭证预演',
        // 2026-12-28（用户要求）：凭证预演只进前端「通知中心」，不再显示在侧栏「立即同步」上方
        // （也不占顶部常驻横幅）；前端 stores/app.js#ingestJobAlerts 按 channel='notice' 分流
        channel: 'notice',
        status: blockedN ? 'warn' : 'ok',
        level: blockedN ? 'error' : ((envN || incN) ? 'warn' : 'ok'),
        trigger: 'schedule',
        message,
        detail: {
          total: detail.total, ok: detail.ok,
          blocked: detail.blocked.slice(0, 10),
          needInput: detail.needInput.slice(0, 10),
          envSkipped: detail.envSkipped.slice(0, 10),
          incomplete: detail.incomplete.slice(0, 10),
          remaining: detail.remaining || 0,
          ms: detail.ms,
        },
      });
    } else {
      alerts.replaceByPrefix(alertPrefix, null);
    }
  } catch (_) { /* 提醒写不进去不影响预演结论 */ }

  // selfAlert：提醒已由本 job 自己按当天前缀写入/撤销，scheduler 不再走 notifyJob 重复 append
  return { status, warn, detail: { ...detail, selfAlert: true, alertId, alertPrefix } };
}

/**
 * 链路自愈巡检（2026-12-22）
 *
 * 解决「事实已具备、工作台自己就能补跑，却只能挂异常等人点」的兜底缺口：
 *   ① 已采集但本地无易税明细行的票 → 只读易税补抓明细（采集按钮/抵扣候选都依赖明细行）；
 *   ② 派生状态/异常漂移 → 自动重算修复并复查（一致性质检原来只报不修）；
 *   ③ 上轮收尾链失败/缺失（当天 daily_sync 已成功）→ 自动重跑一轮收尾链（原来要等次日 9:15）；
 *   ④ 资金计划单/调整申请每日自动刷新（原来只有手动按钮）。
 * 原则：只做工作台自身能力内的事（只读易税 + 本地重算 + 重跑既有入口），不猜数、不写外部业务数据。
 * 发现即留痕：结论按当天前缀写 job_alerts（通知中心/横幅可见；同日结论不变不重复弹），
 * 全部无问题则撤掉当天旧提醒；detail.selfAlert=true 让 scheduler 不重复 append。
 */
async function runSelfHeal(cfg) {
  const sh = require('../localwrite/self_heal');
  const alertPrefix = `self-heal-${precheckYmd()}`;
  let out, alert = null, alertId = null;
  try {
    out = await sh.run({ withTail: true, operator: 'self-heal' });
    alert = sh.alertOf(out);
  } catch (e) {
    out = { version: sh.VERSION, items: {}, notes: [], fixed: 0, remaining: 0, errorCount: 1, error: String((e && e.message) || e).slice(0, 200) };
    alert = { level: 'warn', message: `链路自愈执行失败：${String((e && e.message) || e).slice(0, 200)}` };
  }
  try {
    const alerts = require('./alerts');
    if (alert) {
      const sig = crypto.createHash('sha1').update(String(alert.message)).digest('hex').slice(0, 10);
      alertId = `${alertPrefix}-${sig}`;
      alerts.replaceByPrefix(alertPrefix, {
        id: alertId, at: precheckNow(), jobKey: 'self_heal', label: '链路自愈',
        status: out.errorCount > 0 ? 'failed' : 'ok', level: alert.level, trigger: 'schedule',
        message: alert.message,
        detail: { fixed: out.fixed || 0, remaining: out.remaining || 0, errorCount: out.errorCount || 0, items: out.items || {} },
      });
    } else {
      alerts.replaceByPrefix(alertPrefix, null);
    }
  } catch (_) { /* 提醒写不进去不影响自愈结论 */ }
  const status = out.errorCount > 0 && !(out.fixed > 0) ? 'failed' : 'ok';
  return { status, warn: alert ? alert.message : null, detail: { selfAlert: true, alertId, alertPrefix, selfHeal: out } };
}

/**
 * 序时账增量同步（2026-12-20 阶段 2）：每簿重拉「当月 + 上月」，按 (book, period) 全量替换。
 * 口径 voucherState 默认 '0'（已记账）；含未记账取值待内网实测后回填。
 */
async function runNccSeqSync(cfg) {
  const seq = require('../localwrite/ncc_seq');
  const nowP = seq.currentPeriod();
  const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1);
  const prevP = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const periods = [...new Set([prevP, nowP])];
  const out = await seq.refreshSeq({ body: { periods, voucherState: '0', operator: 'sync' } });
  const okBooks = out.results.filter(r => r.ok).length;
  return {
    status: out.ok ? 'ok' : (okBooks ? 'partial' : 'failed'),
    warn: out.ok ? null : `${out.failed.length} 个账簿未成功`,
    detail: {
      periods, voucherState: out.voucherState, elapsedMs: out.elapsedMs,
      results: out.results.map(r => ({ book: r.book, ok: r.ok, error: r.error || null, periods: r.periods || [] })),
      failed: out.failed,
    },
  };
}

/** job_key → 执行器。unimplemented 的只返回 skipped，不访问任何外部系统 */
const JOBS = {
  daily_sync: { catchup: true, run: runDailySync },
  // 2026-12-22：凭证预演/序时账补上 catchup（错过 4h 窗口内补跑 + 失败退避重试；原来失败后当天不再跑）
  voucher_precheck: { catchup: true, run: runVoucherPrecheck },
  daily_backup: { catchup: true, run: runDailyBackup },
  monthly_balance: { catchup: true, run: runMonthlyBalance },
  weekly_consistency: { catchup: true, run: runWeeklyConsistency },
  ncc_session_keepalive: { catchup: false, run: runNccSessionKeepalive },
  // 2026-12-20 阶段 2：序时账增量（当月+上月）；job_def 无此行时由 scheduler.ensureBuiltinJobs 按 defaultCron 自动补
  ncc_seq_sync: { catchup: true, defaultCron: '40 9 * * *', note: '序时账增量同步（当月+上月）', run: runNccSeqSync },
  // 2026-12-22：链路自愈巡检（每天 10:30，错过 4h 内补跑；job_def 由 ensureBuiltinJobs 自动补登记）
  self_heal: { catchup: true, defaultCron: '30 10 * * *', note: '链路自愈巡检：派生漂移自动修复 / 已采集缺明细补抓 / 上轮收尾链失败重跑 / 资金计划单每日刷新', run: runSelfHeal },
  // 同步收尾链：只能被 post_sync.submit() 显式拉起（job_def 无此键 → 不会被 cron 触发）
  post_sync: { catchup: false, run: runPostSync },
  // 2026-12-09：原先标 unimplemented 的两项，能力其实已并入 daily_sync 的收尾链——
  // post_sync.js:101 调 oa_attach_grab().grab({apply:true}) 完成「附件清单 + 下载 + 上传 OCR + 建票建关系」。
  // 保留这两个键只为兼容历史 job_def（scheduler 读 enabled=0 不再触发），不重复执行，避免同一批附件扫两遍。
  daily_attach_scan: {
    catchup: false,
    unimplemented: '已由 daily_sync 收尾链覆盖（post_sync.js attach 环节），本键为历史兼容保留',
  },
  daily_attach_ocr: {
    catchup: false,
    unimplemented: '已由 daily_sync 收尾链覆盖（post_sync.js attach 环节含 OCR + 建票），本键为历史兼容保留',
  },
};

async function execute(jobKey, cfg) {
  const def = JOBS[jobKey];
  if (!def) {
    return { status: 'skipped', detail: { reason: `未登记的 job_key：${jobKey}` } };
  }
  if (def.unimplemented) {
    return { status: 'skipped', detail: { reason: def.unimplemented } };
  }
  const r = await def.run(cfg);
  return { status: r.status || 'ok', warn: r.warn || null, detail: r.detail || null };
}

module.exports = { JOBS, execute, lastMonthPeriod, pendingVoucherDocs, BACKUP_KEEP_DAYS };
