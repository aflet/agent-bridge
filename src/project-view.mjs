import { inheritedModel, modelPicker } from './model-view.mjs';
import { engineName } from './engines.mjs';
import { dshPicker, dshSelection, sameDsh } from './dsh-view.mjs';

const byId = (id) => document.getElementById(id);

export function projectEditor(request, feedback, rememberNames) {
  const scope = byId('scope-project');
  const defaults = byId('scope-global');
  const list = byId('project-list');
  const input = byId('project-path');
  const load = byId('project-load');
  const editor = byId('project-editor');
  const paused = byId('project-paused');
  const engine = byId('project-engine');
  const harness = dshPicker('project', showEffective);
  const opencode = byId('project-opencode');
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
  let globalEngine = 'opencode';
  let globalModel;
  let globalDsh = dshSelection();
  let savedEngine;
  let savedModel;
  let savedDsh = dshSelection();
  let effective;
  let revision = 0;
  let catalogId = 0;
  let loading = false;
  let catalogRequested = false;
  let modelRequest;
  let editing = false;

  function setBusy(busy) {
    editing = busy;
    for (const el of [list, input, load, save, reset, paused, engine, inherit, verifier, verifierTimeout]) el.disabled = busy;
    modelChoice.setDisabled(busy || loading || opencode.hidden);
    harness.display(opencode.hidden && !editor.hidden, busy);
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
    if (workspace && !editor.hidden) showEngine();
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
    const selected = engine.value || globalEngine;
    const pending = engine.value !== savedEngine || !sameDsh(harness.value(), savedDsh);
    const text = pending ? '待保存' : effective.enabled ? '当前生效' : '当前已暂停';
    const fields = [text, engineName(selected)];
    if (selected === 'opencode' && engine.value === savedEngine) fields.push(modelChoice.describe(savedModel ?? globalModel));
    if (selected === 'dsh') fields.push(harness.describe(globalDsh));
    fields.push(effective.outputDirectory || 'opencode-output');
    byId('project-effective').textContent = fields.join(' · ');
  }

  function showEngine(refresh = false) {
    byId('project-engine-inherit').textContent = '继承全局 · ' + engineName(globalEngine);
    opencode.hidden = (engine.value || globalEngine) === 'dsh';
    harness.inherit(globalDsh);
    harness.display(opencode.hidden, editing);
    if (!opencode.hidden && !catalogRequested) modelRequest = loadModels(refresh);
    modelChoice.setDisabled(editing || loading || opencode.hidden);
    showEffective();
  }

  function setGlobalSelection(value, model, defaults) {
    if (value === globalEngine && model === globalModel && sameDsh(defaults, globalDsh)) return;
    globalEngine = value;
    globalModel = model;
    globalDsh = defaults;
    if (workspace && !editor.hidden && !byId('project-settings').hidden) showEngine();
  }

  async function loadModels(refresh) {
    const id = ++catalogId;
    catalogRequested = true;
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
        modelChoice.setDisabled(editing || opencode.hidden);
      }
    }
  }

  async function edit(action, refreshModels = false) {
    const path = action === 'read' ? input.value.trim() : workspace;
    if (!path) return feedback(note, '请先选择项目或输入绝对路径。', 'error');
    const current = ++revision;
    const refresh = action === 'read' && (refreshModels || workspace === path);
    if (action === 'read') {
      ++catalogId;
      catalogRequested = false;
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
      paused: paused.checked, engine: engine.value || null, model: selection === inheritedModel ? null : selection,
      ...harness.value(),
      outputDirectory: inherit.checked ? null : output.value.trim(),
      verifier: command ? { command, timeoutSeconds } : null,
    } : undefined;
    setBusy(true);
    feedback(note, action === 'read' ? '正在读取项目…' : '正在保存…');
    try {
      const state = await request('opencode_project', { panel, workspace: path, action, overrides });
      if (current !== revision) return;
      if (overrides && (state.overrides.engine ?? null) !== overrides.engine) throw new Error('引擎未保存，重载窗口后重试。');
      const settings = dshSelection(state.overrides);
      if (overrides && !sameDsh(settings, overrides)) throw new Error('Harness 设置未保存，重载窗口后重试。');
      input.value = workspace = state.workspace;
      const message = action === 'read' ? '' : state.saved ? '已保存，下次委托生效。' : '已恢复全局设置。';
      modelChoice.render(state.overrides.model ?? inheritedModel, action === 'read' ? { models: [] } : undefined);
      paused.checked = state.overrides.paused;
      globalEngine = state.global.engine ?? 'opencode';
      globalModel = state.global.model ?? state.effective.model;
      savedDsh = settings;
      globalDsh = dshSelection(state.global);
      harness.render(savedDsh);
      savedEngine = engine.value = state.overrides.engine ?? '';
      savedModel = state.overrides.model;
      inherit.checked = state.overrides.outputDirectory === null;
      output.value = state.overrides.outputDirectory ?? '';
      verifier.value = state.overrides.verifier?.command ?? '';
      verifierTimeout.value = String(state.overrides.verifier?.timeoutSeconds ?? 30);
      inheritedDirectory = state.global.outputDirectory;
      output.placeholder = (inherit.checked && inheritedDirectory) || 'opencode-output';
      effective = state.effective;
      showEngine(refresh);
      editor.hidden = false;
      feedback(note, message);
      if (action !== 'read') await options(current);
    } catch (error) {
      if (current !== revision) return;
      if (action === 'read') editor.hidden = true;
      if (action === 'save') {
        harness.render(savedDsh);
        showEffective();
      }
      feedback(note, error.message, 'error');
    } finally {
      if (current === revision) setBusy(false);
    }
  }

  async function navigate(path, target, active) {
    mode(true);
    const models = target === 'models';
    if (workspace !== path || editor.hidden) {
      input.value = path;
      const read = edit('read', models);
      void options(revision).catch(() => { /* The requested path can still be read directly. */ });
      await read;
    } else {
      // Preserve unsaved project fields when a diagnostic points back to the same editor.
      showEngine();
      if (models && !opencode.hidden && !loading) modelRequest = loadModels(true);
    }
    if (models && !opencode.hidden) await modelRequest;
    if (!active() || byId('project-settings').hidden || input.value !== path) return;
    if (editor.hidden) input.focus();
    else if (models) (opencode.hidden ? engine : byId('project-model')).focus();
    else (inherit.checked ? inherit : output).focus();
  }

  function showGlobal() { mode(false); }
  defaults.addEventListener('click', showGlobal);
  scope.addEventListener('click', open);
  engine.addEventListener('change', () => showEngine());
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
  function resetEditor(id) {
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
  }
  return { reset: resetEditor, setGlobalSelection, navigate, showGlobal };
}
