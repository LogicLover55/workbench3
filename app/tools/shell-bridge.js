#!/usr/bin/env node
'use strict';

/**
 * shell-bridge — 最小 MCP stdio server，只暴露一个 run_shell 工具。
 * 用途：让支持「Local MCP」的桌面端 Agent（Quick Desktop / Kiro / Claude Code）
 *       能在本机执行 node、npm、sqlite3 等命令。
 *
 * 零依赖：只用手写 JSON-RPC over stdio（newline-delimited），无需 npm install。
 *
 * 安全边界：通过环境变量 SHELL_BRIDGE_ROOTS（path.delimiter 分隔）限制 cwd 白名单。
 *          不设则不限目录（仅本机自用时可接受）。
 */

const { spawn } = require('child_process');
const path = require('path');

const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT = 120000;
const MAX_TIMEOUT = 600000;

const ALLOW_ROOTS = (process.env.SHELL_BRIDGE_ROOTS || '')
  .split(path.delimiter)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => path.resolve(s));

function inRoot(p) {
  if (!ALLOW_ROOTS.length) return true;
  const r = path.resolve(p).toLowerCase();
  return ALLOW_ROOTS.some((root) => {
    const base = root.toLowerCase();
    return r === base || r.startsWith(base.endsWith('\\') || base.endsWith('/') ? base : base + path.sep);
  });
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function log(msg) {
  process.stderr.write('[shell-bridge] ' + msg + '\n');
}

function runShell(args) {
  return new Promise((resolve) => {
    const cmd = String(args.command || '');
    if (!cmd.trim()) {
      return resolve({ code: 2, out: '', err: 'empty command' });
    }
    const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
    if (!inRoot(cwd)) {
      return resolve({ code: 3, out: '', err: 'cwd not allowed: ' + cwd });
    }
    const timeout = Math.min(Number(args.timeout_ms) || DEFAULT_TIMEOUT, MAX_TIMEOUT);

    let child;
    try {
      child = spawn(cmd, {
        cwd,
        shell: true,
        windowsHide: true,
        env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }),
      });
    } catch (e) {
      return resolve({ code: 4, out: '', err: e.message });
    }

    let out = '';
    let err = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill();
      } catch (e) {
        /* ignore */
      }
      err += '\n[killed: timeout ' + timeout + 'ms]';
    }, timeout);

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };

    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => {
      err += '\n' + e.message;
      finish(4);
    });
    child.on('close', (code) => finish(code));
  });
}

const TOOLS = [
  {
    name: 'run_shell',
    description:
      '在本机执行一条 shell 命令（Windows 下走 cmd.exe），返回 stdout、stderr 和退出码。' +
      '适合运行 node、npm、npx、sqlite3、git 等 CLI。会等待命令结束再返回，不适合常驻前台服务；' +
      '需要长期运行的服务请在命令里自行放到后台。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令行，例如 "node -v" 或 "npm test"' },
        cwd: { type: 'string', description: '工作目录的绝对路径，缺省为 server 进程的 cwd' },
        timeout_ms: {
          type: 'number',
          description: '超时毫秒数，默认 120000，上限 600000',
        },
      },
      required: ['command'],
    },
  },
];

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      if (!isRequest) return;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'shell-bridge', version: '1.0.0' },
        },
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }

    if (method === 'ping') {
      if (isRequest) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (!isRequest) return;
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      if (!isRequest) return;
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      if (name !== 'run_shell') {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'unknown tool: ' + name }], isError: true } });
        return;
      }
      const r = await runShell(args);
      const text =
        'exit_code: ' + r.code + '\n' +
        '--- stdout ---\n' + (r.out || '(empty)') + '\n' +
        '--- stderr ---\n' + (r.err || '(empty)');
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError: r.code !== 0 },
      });
      return;
    }

    if (isRequest) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
    }
  } catch (e) {
    if (isRequest) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e && e.message ? e.message : e) } });
    }
  }
}

let pending = 0;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      log('skip non-JSON line');
      continue;
    }
    pending += 1;
    handle(msg).finally(() => {
      pending -= 1;
    });
  }
});

process.stdin.on('end', () => {
  const check = () => {
    if (pending <= 0) process.exit(0);
    else setTimeout(check, 50);
  };
  check();
});
log('ready; roots=' + (ALLOW_ROOTS.length ? ALLOW_ROOTS.join(';') : '(unrestricted)'));
