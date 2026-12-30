'use strict';
// 配置不变量校验公用：缺配置 / 违背用户裁决 → 抛 ConfigError（启动失败，不兜底）
class ConfigError extends Error { constructor(m) { super(m); this.name = 'ConfigError'; } }

function req(cond, msg) { if (!cond) throw new ConfigError(msg); }
const isInt = v => Number.isInteger(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

module.exports = { ConfigError, req, isInt, same };
