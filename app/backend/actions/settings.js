'use strict';
/** 动作定义 · 设置（backend/actions，2026-12-16 第二批迁移；含 12-11 科目启用/禁用） */
const settings = require('../localwrite/settings');
const loanPayee = require('../localwrite/loan_payee');
const books = require('../localwrite/books');

module.exports = [
  {
    id: 'settings.subjects.disabled', method: 'POST', path: '/api/settings/subjects/disabled',
    kind: 'local', target: 'wb', v3: true, desc: '科目启用/禁用（写 v3_subject_disabled）',
    handler: settings.setSubjectsDisabled,
  },
  {
    id: 'settings.books.sync', method: 'POST', path: '/api/settings/books/sync',
    kind: 'local', target: 'wb', v3: false, desc: 'books.json→ncc_book 镜像',
    handler: settings.syncBooks,
  },
  // 2026-12-20 阶段 7：新建账套（三源发现 → 确认保存 → 热重载）
  {
    id: 'settings.books.discover', method: 'POST', path: '/api/settings/books/discover',
    kind: 'local', target: 'wb', v3: true, desc: '新建账套：三源发现候选（不落盘）',
    handler: ({ body }) => books.discover({ body }),
  },
  {
    id: 'settings.books.verify', method: 'POST', path: '/api/settings/books/verify',
    kind: 'local', target: 'wb', v3: true, desc: '新建账套：校验草稿（不落盘）',
    handler: ({ body }) => books.verify({ body }),
  },
  {
    id: 'settings.books.save', method: 'POST', path: '/api/settings/books',
    kind: 'local', target: 'wb', v3: true, desc: '新建账套：保存（默认预演，apply:true 写 books.json 并镜像 ncc_book）',
    handler: ({ body }) => books.save({ body }),
  },
  {
    id: 'settings.books.reload', method: 'POST', path: '/api/settings/books/reload',
    kind: 'local', target: 'wb', v3: true, desc: '新建账套：手工改配置后热重载内存配置',
    handler: () => books.reloadCfg(),
  },
  {
    // 2026-12-11：借款单「收款信息」子表补抓（71630/586910/50000 三单识别不到收款单位，
    // 草稿全落到职工借款）。移植 2.1 tools/fetch_loan_payee.js，默认干跑，body.apply:true 才落库。
    // uiOnly:true → 框架统一加 body.trigger==='ui' 闸门（原 localwrite/index.js 内联判断，迁移后等价）。
    id: 'settings.loanPayee', method: 'POST', path: '/api/settings/loan-payee',
    kind: 'local', target: 'wb', v3: true, uiOnly: true,
    desc: '借款单收款信息补抓（收款单位/实际收款人/金额）',
    handler: ({ body }) => loanPayee.fill({
      apply: body.apply === true, onlyPending: body.onlyPending === true, force: body.force === true,
      fdIds: Array.isArray(body.fdIds) ? body.fdIds : null,
      limit: Number(body.limit) || 0, operator: body.operator || 'web',
    }),
  },
];
