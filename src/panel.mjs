import { projectEditor } from './project-view.mjs';
import { taskCenter } from './tasks-view.mjs';
import { live as active, formatDuration, metrics, phase, eventRows, setText, statusLabel } from './activity-view.mjs';
import { visiblePoll } from './poll.mjs';
const checkLabels = { ok: '通过', error: '异常', warning: '请检查' };

function date(value) {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function duration(item) {
  if (!item.finishedAt && !active.has(item.status)) return '';
  return formatDuration((item.finishedAt || Date.now()) - item.createdAt);
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function badge(text, level) {
  const element = node('span', 'badge', text);
  element.dataset.level = level;
  return element;
}

function statusLevel(status) {
  if (status === 'done') return 'ok';
  if (status === 'failed' || status === 'startup_failed') return 'error';
  if (status === 'unknown' || status === 'stopping') return 'warning';
  return active.has(status) ? 'active' : '';
}

export function createPanelTools({ request, labels, feedback, resultLines, onSection, describeModel }) {
  const byId = (id) => document.getElementById(id);
  const sections = ['settings', 'tasks', 'history', 'diagnostics'];
  // Reuse the names already loaded by settings, without querying every job's workspace.
  const projectNames = new Map();
  const projects = projectEditor(request, feedback, (workspace, names) => {
    const key = workspace.toLowerCase();
    projectNames.delete(key);
    if (projectNames.size >= 16) projectNames.delete(projectNames.keys().next().value);
    projectNames.set(key, names);
  });
  const jobModel = (item) => describeModel(item.model, projectNames.get(item.workspace?.toLowerCase()));
  const tasks = taskCenter(request, labels, feedback, jobModel);
  const retention = byId('retention-days');
  const retentionNote = byId('retention-feedback');
  const check = byId('run-check');
  const checkWorkspace = byId('check-workspace');
  const suggestions = byId('check-projects');
  const checkNote = byId('check-feedback');
  const checkList = byId('check-list');
  const list = byId('history-list');
  const historyNote = byId('history-feedback');
  const refresh = byId('history-refresh');
  const prev = byId('history-prev');
  const next = byId('history-next');
  let panel;
  let generation = 0;
  let section;
  let page = 1;
  let pages = 1;
  let historyRequest = 0;
  const historyPoll = visiblePoll();
  let savedDays;
  const rows = new Map();

  async function loadPolicy(days) {
    const current = generation;
    retention.disabled = true;
    feedback(retentionNote, days === undefined ? '正在读取设置…' : '正在保存并检查日志…');
    try {
      const policy = await request('opencode_log_policy', { panel, ...(days !== undefined && { days }) });
      if (current !== generation) return;
      savedDays = policy.days;
      retention.value = String(savedDays);
      const last = policy.last;
      let message = savedDays ? '每天自动检查一次' : '自动清理已关闭';
      if (savedDays && last?.days === savedDays) {
        message = '上次检查 ' + date(last.checkedAt) + ' · 已清理 ' + last.removed + ' 份';
        if (last.errors) message += '有 ' + last.errors + ' 份记录无法处理，已跳过。';
      }
      feedback(retentionNote, message);
    } catch (error) {
      if (current !== generation) return;
      if (savedDays !== undefined) retention.value = String(savedDays);
      feedback(retentionNote, '日志设置暂不可用。' + error.message, 'error');
    } finally {
      if (current === generation) retention.disabled = false;
    }
  }

  async function loadCheckProjects() {
    const current = generation;
    try {
      const data = await request('opencode_project', { panel, action: 'list' });
      if (current === generation) suggestions.replaceChildren(...data.projects.map((p) => new Option(p.workspace, p.workspace)));
    } catch { /* A path can also be typed manually. */ }
  }

  async function runCheck() {
    if (check.disabled) return;
    const current = generation;
    const workspace = checkWorkspace.value.trim();
    check.disabled = checkWorkspace.disabled = true;
    checkList.replaceChildren();
    feedback(checkNote, '正在检查本机环境…');
    try {
      const report = await request('opencode_self_check', { panel, ...(workspace && { workspace }) });
      if (current !== generation) return;
      const passed = report.checks.filter((item) => item.status === 'ok').length;
      feedback(checkNote, (report.project ? '项目' : '全局') + ' · ' + passed + ' / ' + report.checks.length + ' 项通过 · ' + date(report.checkedAt),
        passed === report.checks.length ? 'ok' : 'warning');
      for (const item of report.checks) {
        const row = node('div', 'check-item');
        row.append(node('strong', '', item.title), badge(checkLabels[item.status], item.status), node('p', 'muted', item.message));
        checkList.append(row);
      }
    } catch (error) {
      if (current === generation) feedback(checkNote, '自检失败。' + error.message, 'error');
    } finally {
      if (current === generation) {
        check.disabled = checkWorkspace.disabled = false;
        check.textContent = '重新检查';
      }
    }
  }

  function rowMeta(item) {
    return [date(item.createdAt), duration(item), item.workspace?.split(/[\\/]/).pop()].filter(Boolean).join(' · ');
  }

  function renderRow(item, open = false) {
    const row = node('details', 'job');
    const summary = node('summary');
    const heading = node('span', 'job-heading');
    const title = item.plan?.split('\n')[0] || '任务 ' + item.ticket.slice(0, 8);
    const level = item.acceptance?.status === 'reported' ? 'reported' : statusLevel(item.status);
    heading.append(node('strong', '', title), badge(statusLabel(item, labels), level));
    const meta = node('span', 'job-meta muted', rowMeta(item));
    summary.append(heading, meta);
    const stage = node('span', 'task-phase');
    if (active.has(item.status)) {
      stage.textContent = phase(item);
      summary.append(stage);
    }
    row.append(summary);
    let built = false;
    function expand() {
      if (!row.open || built) return;
      built = true;
      row.append(rowDetails(item));
    }
    row.addEventListener('toggle', expand);
    row.open = open;
    if (open) expand();
    rows.set(item.ticket, { row, item, meta, stage });
    return row;
  }

  function rowDetails(item) {
    const details = node('div', 'job-content');
    if (item.plan) details.append(node('p', '', item.plan));
    const fields = node('dl');
    for (const [label, value] of [
      ['工作目录', item.workspace], ['执行器版本', item.pluginVersion ? 'v' + item.pluginVersion : '未记录'],
      ['执行模型', item.workspace && jobModel(item)],
      ['产物目录', item.outputDirectory], ['任务编号', item.ticket], ['重试来源', item.retryOf],
      ['交接方式', item.handoffSource === 'fallback' ? '本地补交' : undefined],
      ['执行统计', item.activity ? metrics(item) : undefined],
      ['验收记录', item.status === 'done' ? item.acceptance?.message : undefined],
      ['结束时间', item.finishedAt && date(item.finishedAt)], ['退出码', item.exitCode],
      ['本机日志', item.logAvailable === undefined ? null : item.logAvailable ? '已保留' : '无日志'],
    ]) {
      if (value != null) fields.append(node('dt', '', label), node('dd', '', String(value)));
    }
    details.append(fields);
    if (item.activity?.events?.length) {
      const events = node('ol', 'activity-events');
      events.append(...eventRows(item));
      details.append(events);
    }
    if (item.cancelledBeforeStart) details.append(node('p', 'muted', phase(item)));
    if (item.summary || item.problem || item.cleanupWarning || item.logError) {
      const result = node('div', 'job-result');
      result.append(...resultLines(item));
      details.append(result);
    }
    if (item.canRetry || item.canStop) {
      const actions = node('div', 'job-actions');
      const actionLabel = item.canRetry ? '重试任务' : item.status === 'queued' ? '取消排队' : '停止执行';
      const button = node('button', 'utility' + (item.canRetry ? ' primary' : ''), actionLabel);
      button.type = 'button';
      actions.append(button);
      if (item.canRetry) actions.append(node('span', 'muted', '沿用原方案和配置，先检查上次留下的改动。'));
      const message = node('p', 'muted', item.stopProblem);
      message.setAttribute('role', 'status');
      button.addEventListener('click', async () => {
        if (button.disabled) return;
        const current = historyRequest;
        button.disabled = true;
        button.textContent = item.canRetry ? '正在重试…' : '正在停止…';
        try {
          const result = await request(item.canRetry ? 'opencode_job_retry' : 'opencode_job_stop', { ticket: item.ticket });
          if (current !== historyRequest) return;
          await loadHistory(item.canRetry ? 1 : page, result.ticket || item.ticket);
        } catch (error) {
          if (current !== historyRequest) return;
          feedback(message, error.message, 'error');
          button.disabled = false;
          button.textContent = actionLabel;
        }
      });
      details.append(actions, message);
    } else if (item.retryTicket) {
      details.append(node('p', 'muted job-result', '已创建重试任务 ' + item.retryTicket));
    }
    return details;
  }

  // Refresh only unfinished rows. Paging and task details stay in place.
  function pollRows(current) {
    historyPoll.cancel();
    const pending = [...rows.values()].filter(({ item }) => active.has(item.status) || item.retry);
    if (!pending.length || current !== historyRequest) return;
    historyPoll.schedule(async () => {
      let failed = false;
      await Promise.all(pending.map(async ({ row, item, meta, stage }) => {
        try {
          const state = await request('opencode_job_status', { ticket: item.ticket });
          if (current !== historyRequest) return;
          const { ticket, createdAt, workspace, outputDirectory, model, logAvailable } = item;
          const update = { ticket, createdAt, workspace, outputDirectory, model, logAvailable, ...state };
          if (item.status === update.status && item.canStop === update.canStop &&
              item.stopProblem === update.stopProblem && item.retry === update.retry &&
              (!row.open || JSON.stringify(item.activity) === JSON.stringify(update.activity)) &&
              active.has(update.status)) {
            setText(meta, rowMeta(update));
            setText(stage, phase(update));
            Object.assign(item, update);
            return;
          }
          row.replaceWith(renderRow(update, row.open));
        } catch { failed = true; }
      }));
      if (current !== historyRequest) return;
      feedback(historyNote, failed ? '部分任务状态暂时无法读取，将自动重试。' : '');
      pollRows(current);
    }, 5000);
  }

  async function loadHistory(target, focusTicket) {
    const current = ++historyRequest;
    historyPoll.cancel();
    refresh.disabled = prev.disabled = next.disabled = true;
    feedback(historyNote, '正在读取任务…');
    try {
      const history = await request('opencode_history', { panel, page: target });
      if (current !== historyRequest) return;
      page = history.page;
      pages = history.pages;
      byId('history-count').textContent = '本机任务 · ' + history.total;
      const expanded = new Set([...rows.values()].filter(({ row }) => row.open).map(({ item }) => item.ticket));
      rows.clear();
      list.replaceChildren(...history.items.map((item) => renderRow(item, item.ticket === focusTicket || expanded.has(item.ticket))));
      byId('history-page').textContent = '第 ' + page + ' / ' + pages + ' 页';
      byId('history-pager').hidden = pages < 2;
      let note = history.total ? '' : '还没有任务。首次交接后，执行记录会显示在这里。';
      if (history.unreadable) note += '已跳过 ' + history.unreadable + ' 条不完整记录。';
      feedback(historyNote, note);
      pollRows(current);
    } catch (error) {
      if (current === historyRequest) feedback(historyNote, '读取任务历史失败。' + error.message, 'error');
    } finally {
      if (current === historyRequest) {
        refresh.disabled = false;
        prev.disabled = page <= 1;
        next.disabled = page >= pages;
      }
    }
  }

  function select(value, reset = false) {
    if (!reset && section === value) return;
    const leavingTasks = section === 'tasks';
    section = value;
    for (const key of sections) {
      byId('nav-' + key).setAttribute('aria-pressed', String(key === section));
      byId(key + '-view').hidden = key !== section;
    }
    byId('status-view').hidden = section !== 'settings';
    ++historyRequest;
    historyPoll.cancel();
    if (!reset) onSection(section);
    if (section === 'tasks' || leavingTasks) tasks(section === 'tasks' ? panel : undefined);
    if (section === 'history') void loadHistory(page);
    if (section === 'diagnostics') void loadCheckProjects();
  }

  for (const key of sections) byId('nav-' + key).addEventListener('click', () => select(key));
  retention.addEventListener('change', () => loadPolicy(Number(retention.value)));
  check.addEventListener('click', runCheck);
  checkWorkspace.addEventListener('input', () => {
    checkList.replaceChildren();
    feedback(checkNote, '');
    check.textContent = '运行自检';
  });
  refresh.addEventListener('click', () => loadHistory(page));
  prev.addEventListener('click', () => loadHistory(page - 1));
  next.addEventListener('click', () => loadHistory(page + 1));

  function reset(id) {
    projectNames.clear();
    ++generation;
    panel = id;
    projects(panel);
    select('settings', true);
    savedDays = undefined;
    page = pages = 1;
    rows.clear();
    list.replaceChildren();
    checkList.replaceChildren();
    check.disabled = checkWorkspace.disabled = false;
    checkWorkspace.value = '';
    suggestions.replaceChildren();
    check.textContent = '运行自检';
    feedback(checkNote, '');
    if (panel) void loadPolicy();
  }
  return { reset };
}
