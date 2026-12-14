import { inheritedModel, modelPicker } from './model-view.mjs';

const byId = (id) => document.getElementById(id);

export function projectEditor(request, feedback, rememberNames) {
  const scope = byId('scope-project');
  const defaults = byId('scope-global');
  const list = byId('project-list');
  const input = byId('project-path');
  const load = byId('project-load');
  const editor = byId('project-editor');
  const paused = byId('project-paused');
  const modelChoice = modelPicker({ project: true });
  const modelNote = byId('project-model-note');
  const inherit = byId('project-inherit');
  const output = byId('project-output');
  const verifier = byId('project-verifier');
  const verifierTimeout = byId('project-verifier-timeout');
  const save = byId('project-save');
  const reset = byId('project-reset');
  const note = byId('project-note');
  let panel;
  let workspace;
  let inheritedDirectory = '';
  let effective;
  let revision = 0;
  let catalogId = 0;
  let loading = false;
  let editing = false;

  function setBusy(busy) {
    editing = busy;
    for (const el of [list, input, load, save, reset, paused, inherit, verifier, verifierTimeout]) el.disabled = busy;
    modelChoice.setDisabled(busy || loading);
    output.disabled = busy || inherit.checked;
  }

  function mode(project) {
    defaults.setAttribute('aria-pressed', String(!project));
    scope.setAttribute('aria-pressed', String(project));
    byId('global-settings').hidden = project;
    byId('project-settings').hidden = !project;
  }

  async function options(current) {
    const data = await request('opencode_project', { panel, action: 'list' });
    if (current !== revision) return;
    list.replaceChildren(new Option('选择最近或已配置的项目', ''),
      ...data.projects.map((item) => new Option((item.saved ? '已配置 · ' : '') + item.workspace, item.workspace)));
    list.value = workspace || '';
  }

  async function open() {
    if (!byId('project-settings').hidden) return;
    mode(true);
    const current = ++revision;
    setBusy(true);
    try {
      await options(current);
    } catch (error) {
      if (current === revision) feedback(note, error.message, 'error');
    } finally {
      if (current === revision) setBusy(false);
    }
  }

  function showEffective() {
    byId('project-effective').textContent = (effective.enabled ? '当前生效' : '当前已暂停') + ' · '
      + modelChoice.describe(effective.model) + ' · ' + (effective.outputDirectory || 'opencode-output');
  }

  async function loadModels(refresh) {
    const id = ++catalogId;
    loading = true;
    feedback(modelNote, '正在读取项目模型…');
    try {
      const catalog = await request('opencode_list_models', { panel, workspace, ...(refresh && { refresh: true }) });
      if (id !== catalogId) return;
      modelChoice.render(modelChoice.value(), catalog);
      rememberNames(workspace, catalog.names ?? {});
      showEffective();
      feedback(modelNote, '');
    } catch {
      if (id === catalogId) feedback(modelNote, '模型列表暂不可用，点击「读取」重试。', 'error');
    } finally {
      if (id === catalogId) {
        loading = false;
        modelChoice.setDisabled(editing);
      }
    }
  }

  async function edit(action) {
    const path = action === 'read' ? input.value.trim() : workspace;
    if (!path) return feedback(note, '请先选择项目或输入绝对路径。', 'error');
    const current = ++revision;
    const refresh = action === 'read' && workspace === path;
    if (action === 'read') {
      ++catalogId;
      loading = false;
      editor.hidden = true;
    }
    const command = action === 'save' ? verifier.value.trim() : '';
    const timeoutSeconds = command ? Number(verifierTimeout.value) : 30;
    if (command && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300)) {
      return feedback(note, '检查时限须为 1 到 300 秒的整数。', 'error');
    }
    const selection = modelChoice.value();
    const overrides = action === 'save' ? {
      paused: paused.checked, model: selection === inheritedModel ? null : selection,
      outputDirectory: inherit.checked ? null : output.value.trim(),
      verifier: command ? { command, timeoutSeconds } : null,
    } : undefined;
    setBusy(true);
    feedback(note, action === 'read' ? '正在读取项目…' : '正在保存…');
    try {
      const state = await request('opencode_project', { panel, workspace: path, action, overrides });
      if (current !== revision) return;
      input.value = workspace = state.workspace;
      const message = action === 'read' ? '' : state.saved ? '已保存，下次委托生效。' : '已恢复全局设置。';
      modelChoice.render(state.overrides.model ?? inheritedModel, action === 'read' ? { models: [] } : undefined);
      paused.checked = state.overrides.paused;
      inherit.checked = state.overrides.outputDirectory === null;
      output.value = state.overrides.outputDirectory ?? '';
      verifier.value = state.overrides.verifier?.command ?? '';
      verifierTimeout.value = String(state.overrides.verifier?.timeoutSeconds ?? 30);
      inheritedDirectory = state.global.outputDirectory;
      output.placeholder = (inherit.checked && inheritedDirectory) || 'opencode-output';
      effective = state.effective;
      showEffective();
      editor.hidden = false;
      feedback(note, message);
      if (action === 'read') void loadModels(refresh);
      else await options(current);
    } catch (error) {
      if (current !== revision) return;
      if (action === 'read') editor.hidden = true;
      feedback(note, error.message, 'error');
    } finally {
      if (current === revision) setBusy(false);
    }
  }

  defaults.addEventListener('click', () => mode(false));
  scope.addEventListener('click', open);
  input.addEventListener('input', () => {
    ++catalogId;
    loading = false;
    editor.hidden = true;
    workspace = undefined;
    list.value = '';
    feedback(note, '');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !load.disabled) void edit('read');
  });
  list.addEventListener('change', () => {
    if (!list.value) return;
    input.value = list.value;
    return edit('read');
  });
  load.addEventListener('click', () => edit('read'));
  save.addEventListener('click', () => edit('save'));
  reset.addEventListener('click', () => edit('reset'));
  inherit.addEventListener('change', () => {
    output.disabled = inherit.checked;
    output.placeholder = (inherit.checked && inheritedDirectory) || 'opencode-output';
  });
  return (id) => {
    ++revision;
    ++catalogId;
    loading = false;
    panel = id;
    workspace = undefined;
    mode(false);
    input.value = '';
    editor.hidden = true;
    feedback(note, '');
    setBusy(false);
  };
}
