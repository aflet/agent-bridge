import { engineName } from './engines.mjs';
import { t, isEnglish, locale } from './i18n.mjs';

export const live = new Set(['queued', 'starting', 'running', 'stopping']);
export const labels = {
  get awaiting_confirmation() { return t('待确认', 'Awaiting confirmation'); },
  get queued() { return t('排队中', 'Queued'); },
  get pending() { return t('未执行', 'Not run'); },
  get skipped() { return t('未执行', 'Skipped'); },
  get starting() { return t('启动中', 'Starting'); },
  get running() { return t('执行中', 'Running'); },
  get stopping() { return t('正在停止', 'Stopping'); },
  get stopped() { return t('已停止', 'Stopped'); },
  get done() { return t('执行完成', 'Completed'); },
  get startup_failed() { return t('启动失败', 'Failed to start'); },
  get failed() { return t('执行失败', 'Failed'); },
  get unknown() { return t('状态未确认', 'Unconfirmed'); },
};

export function statusLabel(job, labels) {
  if (job.permission) return t('等待权限确认', 'Permission required');
  if (job.status === 'running' && job.verifying) return job.reviewOwner === 'antigravity'
    ? t('计划检查中', 'Checking plan') : t('项目验收中', 'Verifying project');
  if (job.status === 'done' && job.acceptance?.status === 'passed') return t('验收通过', 'Verified');
  if (job.status === 'failed' && job.acceptance?.status === 'failed') return t('验收失败', 'Verification failed');
  if (job.status === 'unknown' && job.acceptance?.status === 'unverified') return t('无法确认', 'Unverified');
  return labels[job.status] ?? labels.unknown;
}

export function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

const eventKeys = new WeakMap();
export function updateEvents(element, job) {
  const key = locale() + JSON.stringify([job.engine, job.status, job.activity]);
  if (eventKeys.get(element) === key) return;
  eventKeys.set(element, key);
  const rows = eventRows(job);
  element.replaceChildren(...rows);
  element.hidden = !rows.length;
}

export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return seconds + t(' 秒', 's');
  if (seconds < 3600) return Math.floor(seconds / 60) + t(' 分 ', 'm ') + (seconds % 60) + t(' 秒', 's');
  return Math.floor(seconds / 3600) + t(' 小时 ', 'h ') + Math.floor(seconds % 3600 / 60) + t(' 分', 'm');
}

const startupStages = {
  prepare: ['准备执行环境', 'Preparing environment', '准备', 'Setup'],
  initialize: ['初始化 ACP', 'Initializing ACP', 'ACP 初始化', 'ACP init'],
  session: ['创建会话', 'Creating session', '创建会话', 'Session'],
  configure: ['配置模型与模式', 'Configuring model and mode', '配置', 'Config'],
};

function startupDuration(ms) {
  if (ms < 1000) return ms + t(' 毫秒', 'ms');
  return Math.round(ms / 10) / 100 + t(' 秒', 's');
}

export function inactivity(job, now = Date.now()) {
  if (job.permission || job.verifying || !['starting', 'running'].includes(job.status)) return '';
  const since = job.activity?.startup?.since ?? job.activity?.lastEventAt ?? job.activity?.startedAt;
  if (!since || now - since < 300_000) return '';
  const duration = formatDuration(now - since);
  return t('已 ' + duration + ' 无新活动', 'No activity for ' + duration);
}

// The worker stores these labels in Chinese. Match complete event labels, never
// translate a path, tool output, model name or an arbitrary user-supplied string.
const activityLabels = new Map([
  ['等待 Claude Code 响应', 'Waiting for Claude Code'], ['等待 OpenCode 响应', 'Waiting for OpenCode'], ['等待 DeepSeek Harness 响应', 'Waiting for DeepSeek Harness'],
  ['分析任务', 'Analyzing task'], ['生成回复', 'Generating response'], ['收到执行错误', 'Execution error'],
]);
for (const [label, active, action] of [
  ['读取文件', 'Reading file', 'File read'], ['编辑文件', 'Editing file', 'File edit'],
  ['写入文件', 'Writing file', 'File write'], ['应用修改', 'Applying changes', 'Patch'],
  ['查找文件', 'Finding files', 'File search'], ['搜索内容', 'Searching contents', 'Content search'],
  ['查看目录', 'Listing directory', 'Directory listing'], ['运行命令', 'Running command', 'Command'],
  ['读取网页', 'Reading web page', 'Page fetch'], ['搜索资料', 'Searching the web', 'Web search'],
  ['处理子任务', 'Running subtask', 'Subtask'], ['更新任务清单', 'Updating task list', 'Task list update'],
  ['委派子任务', 'Delegating subtask', 'Delegation'], ['等待子智能体', 'Waiting for subagents', 'Wait'],
  ['创建团队任务', 'Creating team task', 'Team task creation'], ['查看团队', 'Listing agents', 'Agent list'],
  ['等待输入', 'Waiting for input', 'Input request'], ['调用工具', 'Calling tool', 'Tool call'],
  ['检查文件', 'Checking file', 'File check'],
]) {
  activityLabels.set(label, active);
  activityLabels.set(label + '完成', action + ' completed');
  activityLabels.set(label + '失败', action + ' failed');
}

function activityLabel(label) {
  if (!isEnglish() || !label) return label;
  const step = /^(开始|已完成)第 (\d+) 步$/.exec(label);
  if (step) return 'Step ' + step[2] + (step[1] === '开始' ? ' started' : ' completed');
  return activityLabels.get(label) ?? label;
}

export function phase(job) {
  if (job.permission) return t('等待权限确认', 'Permission required');
  if (job.status === 'queued') {
    const rank = job.position ? t('队列第 ' + job.position + ' 位', 'Queue position ' + job.position) : t('正在排队', 'Queued');
    return rank + (job.conflict ? t(' · 等待工作目录或产物目录释放', ' · Waiting for the workspace or output directory') : '');
  }
  if (job.status === 'stopping') return labels.stopping;
  if (job.status === 'running' && job.verifying) return job.reviewOwner === 'antigravity'
    ? t('正在运行计划检查', 'Running planned checks') : t('正在执行项目验收', 'Verifying project');
  const idle = inactivity(job);
  const startup = job.activity?.startup;
  if (job.status === 'starting' && Object.hasOwn(startupStages, startup?.stage) && Number.isFinite(startup.since)) {
    const [zh, en] = startupStages[startup.stage];
    return t(zh, en) + ' · ' + (idle || formatDuration(Date.now() - startup.since));
  }
  const current = activityLabel(job.activity?.current);
  if (idle) return idle + ' · ' + (current || t('等待响应', 'Waiting for response'));
  if (job.status === 'starting') return current || t('正在启动 ', 'Starting ') + engineName(job.engine);
  if (job.status === 'running') return current || labels.running;
  if (job.cancelledBeforeStart && startup) return t('启动已取消', 'Startup cancelled');
  if (job.cancelledBeforeStart) return t('已取消排队，未启动 ', 'Cancelled before starting ') + engineName(job.engine);
  return t('执行记录', 'Activity');
}

export function metrics(job, includeTeam = true) {
  const start = job.activity?.startedAt ?? job.createdAt;
  const fields = [];
  if (start && (job.finishedAt || live.has(job.status))) {
    const label = job.status === 'queued' ? t('已等待 ', 'Waiting ') : job.finishedAt ? t('耗时 ', 'Elapsed ') : t('已运行 ', 'Running ');
    fields.push(label + formatDuration((job.finishedAt || Date.now()) - start));
  }
  if (job.activity) {
    const { steps, tools, team, testBlocked, teamBlocked, repeatBlocked, testViolation, startup } = job.activity;
    if (Number.isFinite(startup?.totalMs)) fields.push(t('启动 ', 'Startup ') + startupDuration(startup.totalMs));
    if (includeTeam && team) fields.push(t('智能体 ' + team.total + ' 个（主 1 + 子 ' + team.members.length + '）',
      team.total + (team.total === 1 ? ' agent' : ' agents') + ' (1 lead + ' + team.members.length + ' delegated)'));
    else if (includeTeam && job.engine === 'dsh' && steps) fields.push(t('协作人数未记录', 'Agent count unavailable'));
    if (steps) fields.push(steps + t(' 步', steps === 1 ? ' step' : ' steps'));
    if (Number.isFinite(tools)) fields.push(t('工具调用 ' + tools + ' 次', tools + (tools === 1 ? ' tool call' : ' tool calls')));
    const blocked = (testBlocked || 0) + (teamBlocked || 0) + (repeatBlocked || 0);
    if (blocked) fields.push(t('已拦截 ' + blocked + ' 次', blocked + ' blocked'));
    if (testViolation) fields.push(t('违反禁写测试代码要求', 'Test code restriction violated'));
  }
  return fields.join(' · ');
}

function teamRow(team, status) {
  const element = (tag, style, text) => {
    const node = document.createElement(tag);
    node.className = style;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const tree = element('li', 'agent-tree');
  const head = element('div', 'agent-head');
  const count = team?.members.length;
  const marker = element('span', 'agent-icon');
  marker.setAttribute('aria-hidden', 'true');
  head.append(marker, element('strong', 'agent-name', t('主智能体', 'Lead agent')));
  if (team) {
    const role = count ? t('统筹与汇总', 'Coordination') : t('独立执行', 'Working alone');
    head.append(element('span', 'agent-duty', role));
  }
  const text = team ? t('子智能体 ' + count + ' 个', count + (count === 1 ? ' subagent' : ' subagents'))
    : t('子智能体未记录', 'Subagent count unavailable');
  const badge = element('span', 'agent-count', text);
  badge.dataset.active = String(count > 0);
  head.append(badge);
  tree.append(head);
  if (count) {
    const list = element('ol', 'agent-members');
    team.members.forEach((member, i) => {
      const row = element('li', 'agent-member');
      const index = element('span', 'agent-index', String(i + 1).padStart(2, '0'));
      index.setAttribute('aria-hidden', 'true');
      const name = member.name || t('子智能体 ', 'Agent ') + (i + 1);
      const info = element('div', 'agent-info');
      info.append(element('strong', 'agent-name', name),
        element('span', 'agent-duty', member.role || t('未提供分工', 'No role provided')));
      const state = member.status === 'running' && !live.has(status)
        ? (status === 'stopped' ? 'stopped' : 'unknown') : member.status;
      const label = element('span', 'agent-state', labels[state] ?? labels.unknown);
      label.dataset.state = state;
      row.append(index, info, label);
      list.append(row);
    });
    tree.append(list);
  }
  return tree;
}

export function eventRows(job) {
  const { team, testBlocked, teamBlocked, repeatBlocked, events = [], startup } = job.activity ?? {};
  const rows = [];
  function detail(text, style) {
    const row = document.createElement('li');
    row.className = style;
    row.textContent = text;
    rows.push(row);
  }
  if (team || (job.engine === 'dsh' && job.activity?.steps)) {
    rows.push(teamRow(team, job.status));
  }
  if (startup) {
    const row = document.createElement('li');
    row.className = 'startup-times';
    let count = 0;
    for (const [stage, [, , zh, en]] of Object.entries(startupStages)) {
      const ms = startup.durations?.[stage];
      const interrupted = stage === startup.stage && !live.has(job.status);
      if (!Number.isFinite(ms) && !interrupted) continue;
      const part = document.createElement('span');
      const time = Number.isFinite(ms) ? ' ' + startupDuration(ms) : '';
      part.textContent = t(zh, en) + time + (interrupted ? t('（中断）', ' (interrupted)') : '');
      row.append(part);
      count++;
    }
    if (count) rows.push(row);
  }
  if (testBlocked) detail(t('已拦截测试代码 ' + testBlocked + ' 次', 'Test code blocked × ' + testBlocked), 'guard-action');
  if (teamBlocked) detail(t('已拦截子智能体委派 ' + teamBlocked + ' 次', 'Delegation blocked × ' + teamBlocked), 'guard-action');
  if (repeatBlocked) detail(t('已拦截重复检查 ' + repeatBlocked + ' 次', 'Repeated check blocked × ' + repeatBlocked), 'guard-action');
  for (const event of events) {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = new Date(event.at).toLocaleTimeString(locale(), { hourCycle: 'h23' });
    row.append(time, activityLabel(event.label));
    rows.push(row);
  }
  return rows;
}

export function renderActivity(job) {
  const view = document.getElementById('run-activity');
  view.hidden = !job.activity && job.status !== 'queued' && !job.cancelledBeforeStart;
  if (view.hidden) return;
  view.dataset.live = String(live.has(job.status));
  view.dataset.idle = String(Boolean(inactivity(job)));
  setText(document.getElementById('activity-title'), phase(job));
  setText(document.getElementById('activity-metrics'), metrics(job, false));
  updateEvents(document.getElementById('activity-events'), job);
}
