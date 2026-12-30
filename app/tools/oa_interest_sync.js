'use strict';
/**
 * 项目借款计息表（XMJKJSB）抓取落表：v3_oa_interest_doc / v3_oa_interest_row
 * 用法：bin\node.exe --disable-warning=ExperimentalWarning tools/oa_interest_sync.js [--no-fetch]
 * 口径见 config/rules/oa-interest.json；实现见 backend/localwrite/oa_interest.js#syncFromOa。
 */
const { syncFromOa } = require('../backend/localwrite/oa_interest');

const fetch = !process.argv.includes('--no-fetch');
const r = syncFromOa({ fetch, apply: true });
console.log(JSON.stringify(r, null, 1));
if (r.errors && r.errors.length) process.exitCode = 1;
