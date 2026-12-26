import { claudeEfforts, engineIds, engineName } from './engines.mjs';
import { runAccess } from './access-view.mjs';
import { levelLabel } from './model-view.mjs';
import { t } from './i18n.mjs';

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

function button(text, className, click) {
  const element = node('button', className, text);
  element.type = 'button';
  element.addEventListener('click', click);
  return element;
}

// This editor has no settings writer. Its only mutation is a decision for
// the ticket displayed here, with a single snapshot of the run settings.
export function showExecutionChoice(host, request, job, valid, finish) {
  const { ticket, choice } = job;
  const { token, workspace, goal } = choice;
  const initial = choice.access?.initial ?? choice;
  let defaults = initial.defaults;
  const binding = { ticket, token };
  const root = node('section', 'run-choice');
  const intro = node('div', 'choice-intro');
  const origin = node('div', 'muted choice-source');
  function describeProject(settings) {
    const project = settings.workspace.split(/[\\/]/).filter(Boolean).pop() || settings.workspace;
    const source = settings.source === 'project' ? t('项目配置', 'project settings') : t('全局默认', 'global defaults');
    origin.title = settings.workspace;
    origin.textContent = project + ' · ' + t('已带入', 'Prefilled from ') + source;
  }
  describeProject(initial);
  intro.append(node('div', 'choice-goal', goal), origin);
  const engines = node('div', 'choice-engines');
  engines.setAttribute('role', 'group');
  engines.setAttribute('aria-label', t('执行器', 'Executor'));
  const engineRow = node('div', 'choice-field');
  engineRow.append(node('span', 'muted', t('执行器', 'Executor')), engines);
  const fields = node('div', 'choice-fields');
  const refresh = button(t('刷新模型', 'Refresh models'), 'choice-link', () => load(true));
  function field(label, name) {
    const wrapper = node('div', 'choice-field');
    const heading = node('div', 'choice-heading');
    const caption = node('label', 'muted', label);
    const select = node('select', 'choice-' + name);
    caption.htmlFor = select.id = 'run-' + name + '-' + ticket;
    heading.append(caption);
    if (name === 'model') heading.append(refresh);
    wrapper.append(heading, select);
    fields.append(wrapper);
    return select;
  }
  const model = field(t('模型', 'Model'), 'model');
  const effort = field(t('推理等级', 'Reasoning effort'), 'effort');
  const note = node('div', 'muted');
  note.setAttribute('role', 'status');
  const actions = node('div', 'choice-actions');
  actions.hidden = !choice.saved && !choice.previous;
  const footer = node('div', 'choice-footer');
  const hint = node('span', 'muted choice-hint', t('仅本次生效，下次执行时重新选择', 'Only for this run. You’ll choose again next time.'));
  const confirm = button(t('确认执行', 'Confirm and run'), 'primary', () => decide('confirm'));
  const cancel = button(t('取消', 'Cancel'), 'utility', () => decide('cancel'));
  footer.append(hint, cancel, confirm);
  // A host fold can destroy the iframe. Restore only declined inputs, never
  // manual read grants, persistent consent, or the confirmation token.
  const storageKey = 'agent-bridge:choice:' + ticket;
  const declined = new Set();
  const selection = initialSelection();
  const access = choice.access && runAccess(choice, binding, request, valid, result => {
    defaults = result.defaults;
    describeProject(result);
    select(defaults[result.engine]);
  }, draw, declined, rememberDraft);
  root.append(intro, ...(access ? [access.root] : []), engineRow, fields, actions, note, footer);
  host.replaceChildren(root);
  host.hidden = false;

  let draft, catalog, loading, submitting = false, revision = 0;
  function rememberDraft() {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ expiresAt: choice.expiresAt, workspace: access?.workspace(), ...draft,
        ...(declined.size && { initialWorkspace: initial.workspace, declined: [...declined] }) }));
    } catch { /* Some embedded views disable storage. */ }
  }
  function initialSelection() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey));
      if (saved?.expiresAt === choice.expiresAt && choice.expiresAt > Date.now()) {
        if (saved.initialWorkspace === initial.workspace && Array.isArray(saved.declined)) {
          for (const path of saved.declined) if (typeof path === 'string') declined.add(path);
        }
        if ((saved.workspace ?? workspace) === initial.workspace && engineIds.includes(saved.engine)
            && typeof saved.model === 'string' && typeof saved.effort === 'string') {
          return { engine: saved.engine, model: saved.model, effort: saved.effort };
        }
        if (declined.size) return defaults[initial.engine];
      }
      sessionStorage.removeItem(storageKey);
    } catch { /* Use project defaults on an unavailable or stale draft. */ }
    return defaults[initial.engine];
  }
  const controls = new Map();
  for (const engine of engineIds) {
    const control = button(engine === 'dsh' ? 'Harness' : engineName(engine), 'choice-engine', () => {
      if (draft.engine !== engine) select(defaults[engine]);
    });
    control.title = engineName(engine);
    controls.set(engine, control);
    engines.append(control);
  }
  for (const [setting, label] of [[choice.saved, t('带入已保存的会话配置', 'Use saved chat settings')],
    [choice.previous, t('带入上次执行配置', 'Use previous settings')]]) {
    if (setting) actions.append(button(label, 'choice-link', () => select(setting)));
  }

  function message(text = '', level = '') {
    note.textContent = text;
    note.hidden = !text;
    note.dataset.level = level;
  }

  function draw() {
    const { engine } = draft;
    for (const [id, control] of controls) {
      control.disabled = submitting;
      control.setAttribute('aria-pressed', String(engine === id));
    }
    const ids = new Set(catalog?.models ?? []);
    if (draft.model) ids.add(draft.model);
    const label = id => catalog?.names?.[id] || id;
    const currentModel = catalog?.currentModel || catalog?.defaultModel;
    const follow = t('执行器默认', 'Executor default') + (currentModel ? ' · ' + label(currentModel) : '');
    const names = new Map();
    for (const id of ids) names.set(label(id), (names.get(label(id)) ?? 0) + 1);
    model.replaceChildren(new Option(follow, ''), ...Array.from(ids, id =>
      new Option(names.get(label(id)) > 1 ? label(id) + ' · ' + id : label(id), id)));
    model.value = draft.model;
    model.title = draft.model || follow;
    const levels = new Set(engine === 'dsh' ? ['off', 'low', 'high', 'max']
      : engine === 'claude' ? (catalog?.efforts ?? claudeEfforts) : (catalog?.variants?.[draft.model] ?? []));
    if (draft.effort) levels.add(draft.effort);
    const defaultLevel = engine === 'opencode' && !draft.model
      ? t('选择模型后可用', 'Select a model first') : t('模型默认', 'Model default');
    effort.replaceChildren(new Option(defaultLevel, ''), ...Array.from(levels, id =>
      new Option(id === 'off' ? t('关闭', 'Off') : levelLabel(id), id)));
    effort.value = draft.effort;
    effort.disabled = submitting || !levels.size;
    model.disabled = cancel.disabled = submitting;
    confirm.disabled = submitting || Boolean(access && !access.ready());
    access?.busy(submitting);
    refresh.disabled = submitting || loading;
  }

  async function load(force = false) {
    if (submitting || !valid()) return;
    const current = ++revision;
    loading = true;
    draw();
    message(t('正在读取模型列表…', 'Loading models…'));
    try {
      const result = await request('opencode_list_models', { choice: { ...binding, visible: !document.hidden }, engine: draft.engine,
        ...(access && access.workspace() !== workspace && { workspace: access.workspace() }),
        ...(draft.engine === 'claude' && draft.model && { claudeModel: draft.model }), ...(force && { refresh: true }) });
      if (current !== revision || !valid()) return;
      catalog = result;
      const missing = draft.model && !catalog.models?.includes(draft.model);
      message(missing ? t('当前模型未在列表中，已保留原选择。', 'The selected model is not listed. Your choice was kept.') : '', 'warning');
    } catch {
      if (current !== revision || !valid()) return;
      message(t('模型列表暂时不可用。可刷新或按当前选择执行。', 'Models are unavailable. Refresh or run with the current selection.'), 'warning');
    }
    loading = false;
    draw();
  }

  function select(setting) {
    if (submitting || !valid()) return;
    const edited = Boolean(draft);
    draft = { ...setting };
    void access?.checkEngine(draft.engine);
    if (edited) rememberDraft();
    catalog = undefined;
    void load();
  }
  model.addEventListener('change', () => {
    if (submitting) return;
    draft = { engine: draft.engine, model: model.value, effort: '' };
    rememberDraft();
    if (draft.engine === 'claude') void load();
    else draw();
  });
  effort.addEventListener('change', () => {
    if (submitting) return;
    draft.effort = effort.value;
    rememberDraft();
  });

  async function decide(action) {
    if (submitting || !valid() || (action === 'confirm' && confirm.disabled)) return;
    submitting = true;
    loading = false;
    ++revision;
    draw();
    message(action === 'cancel' ? t('正在取消…', 'Cancelling…') : t('正在提交…', 'Submitting…'));
    try {
      const result = await request('opencode_execution_choice', { ...binding, action,
        ...(action === 'confirm' && { selection: { ...draft }, ...(access && { access: access.value() }) }) });
      try { sessionStorage.removeItem(storageKey); } catch { /* Optional draft. */ }
      if (valid()) finish(result);
    } catch (error) {
      if (!valid()) return;
      // A second window can finish the same prompt, or the reply may have
      // been lost after the server started the job. Never resubmit on error.
      try {
        const current = await request('opencode_job_status', { ticket });
        if (!valid()) return;
        if (current.choice?.token !== token) {
          return finish(current.choice || current.status === 'unknown'
            ? { cancelledBeforeStart: true } : { ...current, ticket });
        }
      } catch { /* Preserve the draft and the original error. */ }
      if (!valid()) return;
      submitting = false;
      draw();
      message(error.message || String(error), 'error');
    }
  }
  select(selection);
}
