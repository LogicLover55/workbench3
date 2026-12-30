'use strict';
/**
 * 安装仓库内 git 钩子：core.hooksPath=.githooks（钩子随仓库分发，不依赖本机 ~/.gitconfig）。
 * 每个账号 / 每个克隆执行一次即可：node app/tools/install_hooks.js
 * 安装后每次 git commit 前自动运行 `tools/check_rules.js --staged`，规则/口径不合规直接拦截提交。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const HOOK_DIR = path.join(REPO, '.githooks');
const HOOK = path.join(HOOK_DIR, 'pre-commit');

function main() {
  if (!fs.existsSync(HOOK)) { console.error(`缺少钩子文件：${HOOK}`); process.exit(1); }
  try { fs.chmodSync(HOOK, 0o755); } catch (e) { /* Windows 无执行位，忽略 */ }
  const r = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: REPO, encoding: 'utf8' });
  if (r.status !== 0) { console.error('设置 core.hooksPath 失败：' + ((r.stderr || '') + (r.stdout || '')).trim()); process.exit(1); }
  const chk = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: REPO, encoding: 'utf8' });
  console.log(`已安装提交前规则闸门：core.hooksPath=${(chk.stdout || '').trim()}（${REPO}）`);
  console.log('之后每次 git commit 会自动运行 tools/check_rules.js --staged；本机任意账号只需执行一次。');
}

main();
