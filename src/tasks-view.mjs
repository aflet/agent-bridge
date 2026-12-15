import { phase, metrics, updateEvents, inactivity, setText } from './activity-view.mjs';
import { retryDelay, visiblePoll } from './poll.mjs';
import { engineName } from './engines.mjs';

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
    setText(stop, confirmed ? '确认停止 ' + confirmed.length + ' 项' : '停止所选' + (selected.size ? ' (' + selected.size + ')' : ''));
    byId('task-selection').hidden = !available.length;
    cancel.hidden = !confirmed;
    filter.disabled = busy;
    limit.disabled = busy || !savedLimit;
  }

  function makeRow(item) {
    const row = node('div', 'task-item');
    const box = node('input', 'task-box');
    const title = item.plan?.split('\n')[0] || '任务 ' + item.ticket.slice(0, 8);
    box.type = 'checkbox';
    box.setAttribute('aria-label', '选择任务 ' + title);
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
    heading.append(node('strong', '', title), status);
    const current = node('span', 'task-phase');
    const meta = node('span', 'muted job-meta');
    summary.append(heading, current, meta);
    const body = node('div', 'job-content');
    body.append(node('p', '', item.plan || title), node('p', 'muted', item.workspace),
      node('p', 'muted', '模型 · ' + jobModel(item)),
      node('p', 'muted', '产物目录 · ' + (item.outputDirectory || 'opencode-output')),
      node('p', 'muted', '编号 · ' + item.ticket));
    const events = node('ol', 'activity-events');
    const single = node('button', 'utility danger job-actions');
    single.type = 'button';
    single.addEventListener('click', () => stopJobs([item.ticket]));
    body.append(events, single);
    details.append(summary, body);
    row.append(box, details);
    return { row, box, status, current, meta, events, single };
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
      filter.replaceChildren(new Option('全部项目', ''), ...projects.map((path) => new Option(path, path)));
      filter.value = projects.includes(chosen) ? chosen : '';
    }
    const shown = visible();
    const previous = [...rows.keys()];
    const current = new Set(shown.map((item) => item.ticket));
    for (const id of previous) if (!current.has(id)) rows.delete(id);
    const nodes = shown.map((item) => {
      const view = rows.get(item.ticket) || makeRow(item);
      rows.set(item.ticket, view);
      setText(view.status, labels[item.status] || labels.unknown);
      view.status.dataset.level = inactivity(item) || ['queued', 'stopping', 'unknown'].includes(item.status) ? 'warning' : 'active';
      setText(view.current, phase(item) + (item.stopProblem ? ' · ' + item.stopProblem : ''));
      setText(view.meta, [engineName(item.engine), item.workspace.split(/[\\/]/).pop(), metrics(item)].filter(Boolean).join(' · '));
      updateEvents(view.events, item);
      view.single.hidden = !item.canStop;
      setText(view.single, item.status === 'queued' ? '取消排队' : '停止执行');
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

  async function refresh(newLimit, message = '') {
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
      feedback(note, message + (state.unreadable ? '有 ' + state.unreadable + ' 条记录暂时无法读取。' : ''));
    } catch (error) {
      if (current !== epoch) return;
      wait = retryDelay(++failures);
      if (savedLimit) limit.value = String(savedLimit);
      feedback(note, '暂时无法更新任务，将自动重试。' + error.message, 'error');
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
      await refresh(undefined, '已请求停止 ' + count + ' 项。' + (count < ids.length ? '其余任务已结束或暂不可停止。' : ''));
    } catch (error) {
      if (current !== epoch) return;
      busy = false;
      selection();
      feedback(note, error.message, 'error');
      poll.schedule(() => refresh(), 3000);
    }
  }

  limit.addEventListener('change', () => refresh(Number(limit.value), '并发上限已保存。'));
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

  return (id) => {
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
      feedback(note, '正在读取任务…');
      render();
      selection();
      poll.schedule(() => refresh());
    }
  };
}
