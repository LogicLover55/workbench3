'use strict';
/** 动作定义 · 报销（backend/actions，2026-12-16 第二批迁移） */
const reimb = require('../localwrite/reimb');

module.exports = [
  {
    id: 'reimb.mark', method: 'POST', path: '/api/reimb/mark',
    kind: 'local', target: 'wb', v3: false, desc: '人工标记',
    handler: reimb.mark,
  },
  {
    id: 'reimb.todoMark', method: 'POST', path: '/api/reimb/todo/mark',
    kind: 'local', target: 'wb', v3: false, desc: '待办标记（写 JSON）',
    handler: reimb.todoMark,
  },
];
