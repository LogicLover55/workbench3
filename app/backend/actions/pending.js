'use strict';
/** 动作定义 · 待判池（backend/actions，2026-12-16 第二批迁移） */
const pending = require('../localwrite/pending');

module.exports = [
  {
    id: 'pending.judge', method: 'POST', path: '/api/pending/judge',
    kind: 'local', target: 'wb', v3: false, desc: '判定项目/模块（写库）',
    handler: pending.judge,
  },
  {
    id: 'pending.ignore', method: 'POST', path: '/api/pending/ignore',
    kind: 'local', target: 'wb', v3: false, desc: '忽略',
    handler: pending.ignore,
  },
  {
    id: 'pending.restore', method: 'POST', path: '/api/pending/restore',
    kind: 'local', target: 'wb', v3: false, desc: '恢复',
    handler: pending.restore,
  },
];
