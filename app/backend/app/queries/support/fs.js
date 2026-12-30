'use strict';
/**
 * 3.0 原生只读 fs（2026-12-17 Phase 5）
 *
 * 原实现：app/queries/legacy/_shim/fs.js（带虚拟根映射的只读 fs）。
 * 现在直接读 3.0 真实目录；任何写操作一律抛 ReadOnlyViolation（读接口不得产生文件副作用）。
 */
const real = require('node:fs');
const { ReadOnlyViolation } = require('../../../repo/readRepo');

const deny = (op) => (p) => {
  throw new ReadOnlyViolation(`3.0 只读查询层：拒绝 fs.${op}(${p == null ? '' : String(p).slice(0, 200)})`);
};

const WRITE_OPS = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'copyFileSync', 'cpSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync',
  'truncateSync', 'chmodSync', 'chownSync', 'utimesSync', 'symlinkSync', 'linkSync', 'mkdtempSync', 'writeSync', 'createWriteStream',
  'writeFile', 'appendFile', 'mkdir', 'copyFile', 'rename', 'unlink', 'rm', 'rmdir'];

const shim = {
  constants: real.constants,
  existsSync(p) { try { return real.existsSync(p); } catch (e) { return false; } },
  readFileSync: real.readFileSync.bind(real),
  statSync: real.statSync.bind(real),
  lstatSync: real.lstatSync.bind(real),
  readdirSync: real.readdirSync.bind(real),
  accessSync(p, m) {
    if (m && (m & real.constants.W_OK)) throw new ReadOnlyViolation(`3.0 只读：拒绝写权限检查 ${p}`);
    return real.accessSync(p, m);
  },
  openSync(p, flags = 'r', mode) {
    if (!/^r$|^rs$/.test(String(flags))) throw new ReadOnlyViolation(`3.0 只读：拒绝以 ${flags} 打开 ${p}`);
    return real.openSync(p, flags, mode);
  },
  readSync: real.readSync.bind(real),
  closeSync: real.closeSync.bind(real),
  fstatSync: real.fstatSync.bind(real),
  createReadStream(p, o) { return real.createReadStream(p, o); },
  realpathSync: real.realpathSync.bind(real),
  promises: {
    readFile: async (p, o) => real.promises.readFile(p, o),
    stat: async (p) => real.promises.stat(p),
    readdir: async (p, o) => real.promises.readdir(p, o),
    access: async (p) => real.promises.access(p),
    writeFile: async (p) => deny('promises.writeFile')(p),
    appendFile: async (p) => deny('promises.appendFile')(p),
    mkdir: async (p) => deny('promises.mkdir')(p),
    rm: async (p) => deny('promises.rm')(p),
    unlink: async (p) => deny('promises.unlink')(p),
    rename: async (p) => deny('promises.rename')(p),
    copyFile: async (p) => deny('promises.copyFile')(p),
  },
};
for (const op of WRITE_OPS) shim[op] = deny(op);
shim.watch = deny('watch');
shim.watchFile = deny('watchFile');

module.exports = shim;
