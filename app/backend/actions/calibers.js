'use strict';
/**
 * 动作定义 · 口径说明 只读查询（backend/actions，2026-12-20 阶段 5）
 *   GET /api/meta/calibers      列表 + 搜索（q / scope）
 *   GET /api/meta/calibers.md   离线 Markdown（dispatch 见 __text 直接下发文本）
 *   GET /api/meta/calibers/:id  单条（就地「?」抽屉）
 */
module.exports = [
  {
    id: 'meta.calibers', method: 'GET', path: '/api/meta/calibers',
    kind: 'read', v3: true,
    desc: '口径说明列表：读 config/rules/calibers.json，支持关键词搜索（q）与按范围过滤（scope）',
    handler: ({ query }) => require('../app/queries/calibers').list(query || {}),
  },
  {
    id: 'meta.calibersMd', method: 'GET', path: '/api/meta/calibers.md',
    kind: 'read', v3: true,
    desc: '口径说明离线 Markdown 导出（支持 q / scope 过滤）',
    handler: ({ query }) => {
      const md = require('../app/queries/calibers').markdown(query || {});
      return { __text: md, contentType: 'text/markdown', asciiName: 'calibers.md', fileName: '口径说明.md' };
    },
  },
  {
    id: 'meta.caliber', method: 'GET', path: '/api/meta/calibers/:id',
    kind: 'read', v3: true,
    desc: '口径说明单条：按编号（如 K-74）取名称 / 口径 / 例子 / 来源',
    handler: ({ params }) => require('../app/queries/calibers').get(params && params.id),
  },
];
