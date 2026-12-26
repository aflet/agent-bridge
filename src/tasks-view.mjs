import { showPermission } from './access-view.mjs';
import { phase, metrics, updateEvents, inactivity, setText, statusLabel } from './activity-view.mjs';
import { retryDelay, visiblePoll } from './poll.mjs';
import { engineName } from './engines.mjs';
import { t } from './i18n.mjs';

const byId = (id) => document.getElementById(id);

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

export function taskCenter(request, labels, feedback, jobModel) {
  const limit = byId('task-limit');
  const filter = byId('task-filter');
  const list = byId('task-list');
  const note = byId('task-feedback');
  const all = byId('task-all');
  const stop = byId('task-stop');
  const cancel = byId('task-cancel');
  const selected = new Set();
  const rows = new Map();
  const poll = visiblePoll();
  let panel, confirmed, savedLimit, filterKey;
  let failures = 0;
  let epoch = 0;
  let busy = false;
  let items = [];
  let notice;

  function notify(zh, en, level) {
    notice = { zh, en, level };
    feedback(note, t(zh, en), level);
  }

  function visible() {
    return items.filter((item) => !filter.value || item.workspace === filter.value);
  }

  function selection() {
    const shown = visible();
    const available = shown.filter((item) => item.canStop);
    const valid = new Set(available.map((item) => item.ticket));
    for (const id of selected) if (!valid.has(id)) selected.delete(id);
    if (confirmed?.some((id) => !selected.has(id))) confirmed = undefined;
    for (const item of shown) {
      const row = rows.get(item.ticket);
      row.box.checked = selected.has(item.ticket);
      row.box.disabled = busy || !item.canStop;
      row.single.disabled = busy;
    }
    all.disabled = busy || !available.length;
    all.indeterminate = selected.size > 0 && selected.size < available.length;
    all.checked = selected.size > 0 && selected.size === available.length;
    stop.disabled = busy || selected.size === 0;
    setText(stop, confirmed
      ? t('确认停止 ' + confirmed.length + ' 项', 'Confirm stop (' + confirmed.length + ')')
      : t('停止所选', 'Stop selected') + (selected.size ? ' (' + selected.size + ')' : ''));
    byId('task-selection').hidden = !available.length;
    cancel.hidden = !confirmed;
    filter.disabled = busy;
    limit.disabled = busy || !savedLimit;
  }

  function makeRow(item) {
    const row = node('div', 'task-item');
    const box = node('input', 'task-box');
    box.type = 'checkbox';
    box.addEventListener('change', () => {
      if (box.checked) selected.add(item.ticket);
      else selected.delete(item.ticket);
      confirmed = undefined;
      selection();
    });
    const details = node('details');
    const summary = node('summary');
    const heading = node('span', 'job-heading');
    const status = node('span', 'badge');
    const title = node('strong');
    heading.append(title, status);
    const current = node('span', 'task-phase');
    const meta = node('span', 'muted job-meta');
    summary.append(heading, current, meta);
    const body = node('div', 'job-content');
    const plan = node('p');
    const model = node('p', 'muted');
    const output = node('p', 'muted');
    const ticket = node('p', 'muted');
    body.append(plan, node('p', 'muted', item.workspace), model, output, ticket);
    function relocalize() {
      const text = item.plan?.split('\n')[0] || t('任务 ', 'Task ') + item.ticket.slice(0, 8);
      box.setAttribute('aria-label', t('选择任务 ', 'Select task ') + text);
      setText(title, text);
      setText(plan, item.plan || text);
      setText(model, t('模型 · ', 'Model · ') + jobModel(item));
      setText(output, t('产物目录 · ', 'Output · ') + (item.outputDirectory || 'opencode-output'));
      setText(ticket, t('编号 · ', 'ID · ') + item.ticket);
    }
    relocalize();
    const events = node('ol', 'activity-events');
    const single = node('button', 'utility danger job-actions');
    single.type = 'button';
    single.addEventListener('click', () => stopJobs([item.ticket]));
    body.append(events, single);
    details.append(summary, body);
    const permission = node('div', 'task-permission');
    permission.hidden = true;
    row.append(box, details, permission);
    return { row, permission, box, status, current, meta, events, single, relocalize };
  }

  function render() {
    const queued = items.filter((item) => item.status === 'queued').length;
    setText(byId('task-running'), String(items.length - queued));
    setText(byId('task-queued'), String(queued));
    const projects = [...new Set(items.map((item) => item.workspace))].sort();
    filter.hidden = projects.length < 2;
    if (filterKey !== JSON.stringify(projects)) {
      const chosen = filter.value;
      filterKey = JSON.stringify(projects);
      filter.replaceChildren(new Option(t('全部项目', 'All projects'), ''), ...projects.map((path) => new Option(path, path)));
      filter.value = projects.includes(chosen) ? chosen : '';
    }
    const shown = visible();
    const previous = [...rows.keys()];
    const current = new Set(shown.map((item) => item.ticket));
    for (const id of previous) if (!current.has(id)) rows.delete(id);
    const nodes = shown.map((item) => {
      const view = rows.get(item.ticket) || makeRow(item);
      rows.set(item.ticket, view);
      setText(view.status, statusLabel(item, labels));
      if (view.token !== item.permission?.token) {
        view.token = item.permission?.token;
        if (item.permission) showPermission(view.permission, request, item, () => { if (panel && !busy) void refresh(); });
        else {
          view.permission.hidden = true;
          view.permission.replaceChildren();
        }
      }
      view.status.dataset.level = item.permission || inactivity(item) || ['queued', 'stopping', 'unknown'].includes(item.status) ? 'warning' : 'active';
      const problem = item.stopProblem === '未能停止 ' + engineName(item.engine) + '，任务仍在执行。请稍后重试。'
        ? t(item.stopProblem, 'Could not stop ' + engineName(item.engine) + '. The task is still running. Try again later.')
        : item.stopProblem;
      setText(view.current, phase(item) + (problem ? ' · ' + problem : ''));
      setText(view.meta, [engineName(item.engine), item.workspace.split(/[\\/]/).pop(), metrics(item)].filter(Boolean).join(' · '));
      updateEvents(view.events, item);
      view.single.hidden = !item.canStop;
      setText(view.single, item.status === 'queued' ? t('取消排队', 'Cancel queued task') : t('停止执行', 'Stop task'));
      return view.row;
    });
    if (shown.length !== previous.length || shown.some((item, i) => item.ticket !== previous[i])) {
      list.replaceChildren(...nodes);
      // Keep the key order in sync with the rendered order for the next refresh.
      const order = shown.map((item) => [item.ticket, rows.get(item.ticket)]);
      rows.clear();
      for (const [key, value] of order) rows.set(key, value);
    }
    byId('task-empty').hidden = !savedLimit || shown.length > 0;
  }

  async function refresh(newLimit, [zh = '', en = ''] = []) {
    const current = ++epoch;
    poll.cancel();
    if (newLimit !== undefined) {
      busy = true;
      selection();
    }
    let wait;
    try {
      const state = await request('opencode_tasks', { panel, ...(newLimit !== undefined && { limit: newLimit }) });
      if (current !== epoch) return;
      failures = 0;
      savedLimit = state.limit;
      if (limit.value !== String(state.limit)) limit.value = String(state.limit);
      items = state.items;
      wait = items.length ? 1000 : 10_000;
      render();
      const count = state.unreadable;
      notify(zh + (count ? '有 ' + count + ' 条记录暂时无法读取。' : ''),
        en + (count ? 'Could not read ' + count + (count === 1 ? ' record.' : ' records.') : ''));
    } catch (error) {
      if (current !== epoch) return;
      wait = retryDelay(++failures);
      if (savedLimit) limit.value = String(savedLimit);
      notify('暂时无法更新任务，将自动重试。' + error.message, 'Unable to update tasks. Retrying automatically. ' + error.message, 'error');
    } finally {
      if (current === epoch) {
        busy = false;
        selection();
        poll.schedule(() => refresh(), wait);
      }
    }
  }

  async function stopJobs(ids) {
    if (busy || !ids.length) return;
    const current = ++epoch;
    poll.cancel();
    busy = true;
    confirmed = undefined;
    selection();
    try {
      const results = [];
      for (let offset = 0; offset < ids.length; offset += 100) {
        const response = await request('opencode_jobs_stop', { panel, tickets: ids.slice(offset, offset + 100) });
        results.push(...response.results);
      }
      if (current !== epoch) return;
      const count = results.filter((item) => item.requested).length;
      for (const id of ids) selected.delete(id);
      await refresh(undefined, [
        '已请求停止 ' + count + ' 项。' + (count < ids.length ? '其余任务已结束或暂不可停止。' : ''),
        'Stop requested for ' + count + (count === 1 ? ' task. ' : ' tasks. ') +
          (count < ids.length ? 'Other tasks have finished or cannot be stopped now. ' : ''),
      ]);
    } catch (error) {
      if (current !== epoch) return;
      busy = false;
      selection();
      notify(error.message, error.message, 'error');
      poll.schedule(() => refresh(), 3000);
    }
  }

  limit.addEventListener('change', () => refresh(Number(limit.value), ['并发上限已保存。', 'Concurrency limit saved. ']));
  filter.addEventListener('change', () => { selected.clear(); confirmed = undefined; render(); selection(); });
  all.addEventListener('change', () => {
    selected.clear();
    if (all.checked) for (const item of visible()) if (item.canStop) selected.add(item.ticket);
    confirmed = undefined;
    selection();
  });
  cancel.addEventListener('click', () => { confirmed = undefined; selection(); });
  stop.addEventListener('click', () => {
    if (busy || !selected.size) return;
    if (confirmed) return stopJobs(confirmed);
    confirmed = [...selected];
    selection();
  });

  function activate(id) {
    ++epoch;
    poll.cancel();
    panel = id;
    selected.clear();
    rows.clear();
    list.replaceChildren();
    items = [];
    confirmed = savedLimit = filterKey = undefined;
    filter.value = '';
    busy = false;
    failures = 0;
    if (panel) {
      notify('正在读取任务…', 'Loading tasks…');
      render();
      selection();
      poll.schedule(() => refresh());
    }
  }
  activate.relocalize = () => {
    if (!panel) return;
    filterKey = undefined;
    for (const row of rows.values()) {
      row.relocalize();
      if (row.token) row.token = undefined;
    }
    render();
    selection();
    if (notice) feedback(note, t(notice.zh, notice.en), notice.level);
  };
  return activate;
}
