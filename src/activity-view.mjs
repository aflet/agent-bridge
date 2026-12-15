import { engineName } from './engines.mjs';

export const live = new Set(['queued', 'starting', 'running', 'stopping']);
export const labels = {
  queued: '排队中', pending: '未执行', skipped: '未执行', starting: '启动中', running: '执行中',
  stopping: '正在停止', stopped: '已停止',
  done: '执行完成', startup_failed: '启动失败', failed: '执行失败', unknown: '状态未确认',
};

export function statusLabel(job, labels) {
  if (job.status === 'running' && job.verifying) return job.reviewOwner === 'antigravity' ? '计划检查中' : '项目验收中';
  if (job.status === 'done' && job.acceptance?.status === 'passed') return '验收通过';
  if (job.status === 'failed' && job.acceptance?.status === 'failed') return '验收失败';
  if (job.status === 'unknown' && job.acceptance?.status === 'unverified') return '无法确认';
  return labels[job.status] ?? labels.unknown;
}

export function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

const eventKeys = new WeakMap();
export function updateEvents(element, job) {
  const events = job.activity?.events ?? [];
  const key = JSON.stringify(events);
  if (eventKeys.get(element) === key) return;
  eventKeys.set(element, key);
  element.replaceChildren(...eventRows(job));
  element.hidden = !events.length;
}

export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return seconds + ' 秒';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
  return Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分';
}

export function inactivity(job, now = Date.now()) {
  if (job.verifying || !['starting', 'running'].includes(job.status)) return '';
  const since = job.activity?.lastEventAt ?? job.activity?.startedAt;
  if (!since || now - since < 300_000) return '';
  return '已 ' + formatDuration(now - since) + ' 无新活动';
}

export function phase(job) {
  if (job.status === 'queued') {
    const rank = job.position ? '队列第 ' + job.position + ' 位' : '正在排队';
    return rank + (job.conflict ? ' · 等待工作目录或产物目录释放' : '');
  }
  if (job.status === 'stopping') return '正在停止';
  if (job.status === 'running' && job.verifying) return job.reviewOwner === 'antigravity' ? '正在运行计划检查' : '正在执行项目验收';
  const idle = inactivity(job);
  if (idle) return idle + ' · ' + (job.activity.current || '等待响应');
  if (job.status === 'starting') return job.activity?.current || '正在启动 ' + engineName(job.engine);
  if (job.status === 'running') return job.activity?.current || '执行中';
  if (job.cancelledBeforeStart) return '已取消排队，未启动 ' + engineName(job.engine);
  return '执行记录';
}

export function metrics(job) {
  const start = job.activity?.startedAt ?? job.createdAt;
  const fields = [];
  if (start && (job.finishedAt || live.has(job.status))) {
    const label = job.status === 'queued' ? '已等待 ' : job.finishedAt ? '耗时 ' : '已运行 ';
    fields.push(label + formatDuration((job.finishedAt || Date.now()) - start));
  }
  if (job.activity) {
    if (job.activity.steps) fields.push(job.activity.steps + ' 步');
    if (Number.isFinite(job.activity.tools)) fields.push('工具调用 ' + job.activity.tools + ' 次');
  }
  return fields.join(' · ');
}

export function eventRows(job) {
  return (job.activity?.events || []).map((event) => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false });
    row.append(time, event.label);
    return row;
  });
}

export function renderActivity(job) {
  const view = document.getElementById('run-activity');
  view.hidden = !job.activity && job.status !== 'queued' && !job.cancelledBeforeStart;
  if (view.hidden) return;
  view.dataset.live = String(live.has(job.status));
  view.dataset.idle = String(Boolean(inactivity(job)));
  setText(document.getElementById('activity-title'), phase(job));
  setText(document.getElementById('activity-metrics'), metrics(job));
  updateEvents(document.getElementById('activity-events'), job);
}
