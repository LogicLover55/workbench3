// 同步与操作台：抓取批次、计划任务、同步前检查；立即同步/重算在并行期禁用
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray } from '../lib/pick.js';
import { col } from './_cols.js';
import { syncAgeHours } from '../stores/app.js';

const lead = () => ({ label: '小时未同步', value: syncAgeHours.value == null ? null : Math.floor(syncAgeHours.value), tone: syncAgeHours.value == null || syncAgeHours.value > 12 ? 'warn' : 'ok' });
const W = [{ key: 'sync.daily', scope: 'page' }, { key: 'sync.recalc', scope: 'page' }];

export default definePage({
  name: 'sync',
  title: '同步与操作台',
  tabs: [
    {
      key: 'runs', label: '抓取批次', load: ctx => api.sync.runs(ctx), rows: d => findArray(d), lead,
      kpis: (d, rows) => [{ key: 'failed', label: '失败批次', value: rows.filter(r => r.status === 'failed').length, tone: 'danger', filter: r => r.status === 'failed' }],
      columns: [col.text('source_system', '来源', ['source_system']), col.text('fetch_type', '类型', ['fetch_type']), col.text('status', '结果', ['status']), col.text('total_count', '总数', ['total_count']),
        col.text('inserted_count', '新增', ['inserted_count']), col.text('updated_count', '更新', ['updated_count']), col.date('started_at', '开始', ['started_at'], { len: 16 }), col.text('error_message', '错误', ['error_message'], { max: 50 })],
      rowKey: 'id', writes: W,
    },
    { key: 'jobs', label: '计划任务', load: () => api.sync.jobs(), rows: d => findArray(d), lead,
      columns: [col.text('key', '任务', ['key']), col.text('cron', '周期', ['cron']), col.bool('enabled', '启用', ['enabled']), col.date('lastRunAt', '上次运行', ['lastRunAt'], { len: 16 }), col.text('lastStatus', '结果', ['lastStatus']), col.text('note', '说明', ['note'], { max: 40 })], rowKey: 'key', writes: W },
    { key: 'precheck', label: '同步前检查', load: ctx => api.sync.precheck(ctx), rows: d => findArray(d, ['checks']), lead,
      kpis: (d, rows) => [{ key: 'bad', label: '未通过', value: rows.filter(r => !r.ok).length, tone: 'danger', filter: r => !r.ok }],
      columns: [col.text('label', '检查项', ['label', 'key']), col.bool('ok', '通过', ['ok']), col.text('detail', '说明', ['detail', 'note', 'message'], { max: 60 })], rowKey: 'key', writes: W },
  ],
});
