'use strict';
/**
 * 外部调用拒绝层（2026-12-17 Phase 5 原生化）
 *
 * 原实现：app/queries/legacy/_shim/deny.js。
 * 3.0 读接口不触发抓取、不连 NCC / 易税 / OA、不起子进程；查询路径一旦走到这里即抛 ExternalCallDenied。
 */
const realNet = require('node:net');

class ExternalCallDenied extends Error {
  constructor(what) {
    super(`3.0 只读查询层：读接口不调用外部系统 / 子进程（拒绝 ${what}）`);
    this.name = 'ExternalCallDenied'; this.code = 'EXTERNAL_DENIED'; this.status = 403;
  }
}
const deny = (what) => function denied() { throw new ExternalCallDenied(what); };

const child_process = {};
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child_process[k] = deny(`child_process.${k}`);

const net = {
  isIP: realNet.isIP, isIPv4: realNet.isIPv4, isIPv6: realNet.isIPv6,
  connect: deny('net.connect'), createConnection: deny('net.createConnection'), createServer: deny('net.createServer'),
  Socket: class { constructor() { throw new ExternalCallDenied('net.Socket'); } },
};
const http = { request: deny('http.request'), get: deny('http.get'), createServer: deny('http.createServer'), Agent: class {} };
const https = { request: deny('https.request'), get: deny('https.get'), Agent: class {} };
const fetch = async (url) => { throw new ExternalCallDenied(`fetch(${String(url).slice(0, 80)})`); };

/** 整个模块拒绝：任何函数属性调用即抛（抓取器 fetchers/*、写入器 lib/ncc/insert、调度 jobs/scheduler） */
function denyModule(name, consts = {}) {
  return new Proxy(consts, {
    get(target, k) {
      if (k in target) return target[k];
      if (k === '__esModule' || typeof k === 'symbol') return undefined;
      return deny(`${name}.${String(k)}`);
    },
  });
}

module.exports = { ExternalCallDenied, deny, child_process, net, http, https, fetch, denyModule };
