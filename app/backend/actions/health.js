'use strict';
/**
 * 动作定义 · 数据源健康度 / 悬挂写入 只读查询（backend/actions，2026-12-16 收口⑥；2026-12-20 阶段 0 · A3 追加）
 */
module.exports = [
  {
    id: 'sources.health', method: 'GET', path: '/api/v3/sources/health',
    kind: 'read', v3: true,
    desc: '数据源健康度：OA/易税/NCC 各自健康状态+原因+最近一次每日同步结论（只读 fetch_run / job_run / NCC 会话文件，不联网不抓取）',
    handler: () => require('../app/queries/sourceHealth').health(),
  },
  {
    id: 'gateway.dangling', method: 'GET', path: '/api/v3/gateway/dangling',
    kind: 'read', v3: true,
    desc: '悬挂写入清单：writing / write_unknown 超过 2 分钟仍未收尾的外部写记录（只读 v3_external_write，不联网）',
    handler: () => require('../app/queries/writeDangling').dangling(),
  },
];
