import { inheritedModel, modelPicker } from './model-view.mjs';
import { engineName, isClaudeModel, outputTokenKey, outputTokenKeys } from './engines.mjs';
import { claudePicker, claudeSelection, sameClaude } from './claude-view.mjs';
import { dshPicker, dshSelection, sameDsh } from './dsh-view.mjs';
import { t } from './i18n.mjs';
import { renderEngineTip } from './engine-tip.mjs';

const byId = (id) => document.getElementById(id);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const messages = new Map([
  ['正在读取会话…', 'Loading conversations…'],
  ['正在读取会话配置…', 'Loading conversation…'],
  ['正在读取会话模型…', 'Loading conversation models…'],
  ['模型列表暂不可用，点击「读取」重试。', 'Model list unavailable. Select Load to try again.'],
  ['请选择会话或输入会话 ID。', 'Select a conversation or enter a conversation ID.'],
  ['会话 ID 须为有效 UUID。', 'Enter a valid conversation ID.'],
  ['最大输出 Token 须为正整数，或留空继承上级。', 'Enter a positive whole number or leave blank to inherit from project or global.'],
  ['输出上限未保存，请重载后重试。', 'Output limit not saved. Reload and try again.'],
  ['正在保存…', 'Saving…'],
  ['引擎未保存，重载窗口后重试。', 'Engine not saved. Reload the window and try again.'],
  ['Harness 设置未保存，重载窗口后重试。', 'Harness settings not saved. Reload the window and try again.'],
  ['Claude Code 模型标识无效。', 'Invalid Claude Code model ID.'],
  ['Claude Code 模型未保存。', 'Could not save the Claude Code model.'],
  ['已保存，下次委托生效。', 'Saved. Applies to the next task.'],
  ['已恢复继承设置。', 'Restored inherited settings.'],
]);

export function conversationEditor(request, showFeedback, rememberNames) {
  const scope = byId('scope-conversation');
  const defaults = byId('scope-global');
  const projectScope = byId('scope-project');
  const list = byId('conversation-list');
  const refresh = byId('conversation-refresh');
  const input = byId('conversation-id');
  const load = byId('conversation-load');
  const editor = byId('conversation-editor');
  const workspaceHint = byId('conversation-workspace');
  const engine = byId('conversation-engine');
  const tokens = byId('conversation-output-tokens');
  let inheritedState = {};
  let draftLimits = {};
  let savedLimits = {};
  let currentLimitKey;
  const harness = dshPicker('conversation', showEffective, request);
  const claude = byId('conversation-claude');
  const claudeChoice = claudePicker('conversation', request, showEffective);
  let savedClaude = claudeSelection();
  let claudeRequest;
  const opencode = byId('conversation-opencode');
  const modelChoice = modelPicker({ scope: 'conversation', onChange: showEffective });
  const modelNote = byId('conversation-model-note');
  const save = byId('conversation-save');
  const reset = byId('conversation-reset');
  const note = byId('conversation-note');
  let panel;
  let conversationId;
  let workspace = '';
  let title = '';
  let conversations;
  let savedEngine;
  let savedModel;
  let savedDsh = dshSelection();
  let effective;
  let revision = 0;
  let catalogId = 0;
  let loading = false;
  let catalogRequested = false;
  let modelRequest;
  let harnessRequest;
  let editing = false;
  let globalCache;
  const notes = new Map();

  function feedback(element, message, level) {
    notes.set(element, { message, level });
    showFeedback(element, t(message, messages.get(message) ?? message), level);
  }

  function setBusy(busy) {
    editing = busy;
    for (const el of [list, refresh, input, load, save, reset, engine, tokens]) el.disabled = busy;
    modelChoice.setDisabled(busy || loading || opencode.hidden);
    harness.display((engine.value || inheritedEngine()) === 'dsh' && !editor.hidden, busy);
    claudeChoice.display(!claude.hidden, busy);
  }

  function inheritedEngine() {
    return inheritedState.engine ?? 'opencode';
  }

  function mode(conversation) {
    defaults.setAttribute('aria-pressed', String(!conversation));
    projectScope.setAttribute('aria-pressed', 'false');
    scope.setAttribute('aria-pressed', String(conversation));
    byId('global-settings').hidden = conversation;
    byId('project-settings').hidden = true;
    byId('conversation-settings').hidden = !conversation;
  }

  function renderOptions(value) {
    list.replaceChildren(new Option(t('选择最近或已配置的会话', 'Select a recent or configured conversation'), ''),
      ...(conversations ?? []).map((item) => new Option(
        (item.saved ? t('已配置 · ', 'Configured · ') : '') +
        (item.title || item.conversationId) + (item.workspace ? ' · ' + item.workspace : ''),
        item.conversationId)));
    list.value = value ?? '';
  }

  async function options(current) {
    const data = await request('opencode_conversation', { panel, action: 'list' });
    if (current !== revision) return;
    conversations = data.conversations ?? [];
    renderOptions(conversationId || list.value || '');
  }

  async function open() {
    if (!byId('conversation-settings').hidden) return;
    mode(true);
    if (conversationId && !editor.hidden) showEngine();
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

  function renderMeta() {
    workspaceHint.textContent = t('关联工作区：', 'Workspace: ') + (workspace || t('未记录工作区', 'No workspace recorded'));
  }

  function showEffective() {
    const selected = engine.value || inheritedEngine();
    renderEngineTip('conversation-engine-tip', selected);
    const modelValue = modelChoice.value();
    const expectedModel = savedModel === null ? inheritedModel : savedModel;
    const pending = engine.value !== savedEngine || !sameDsh(harness.value(), savedDsh) ||
      !sameClaude(claudeChoice.value(), savedClaude) ||
      Object.keys(draftLimits).some((key) => draftLimits[key] !== savedLimits[key]) ||
      (selected === 'opencode' && modelValue !== expectedModel);
    const text = pending ? t('待保存', 'Unsaved') : effective?.enabled ? t('当前生效', 'Active') : t('当前已暂停', 'Paused');
    const fields = [text, engineName(selected)];
    if (selected === 'opencode') {
      const selection = modelValue === inheritedModel ? inheritedState.model : modelValue;
      if (selection !== undefined) fields.push(modelChoice.describe(selection || ''));
    }
    if (selected === 'dsh') fields.push(harness.describe(dshSelection(inheritedState)));
    if (selected === 'claude') {
      const chosen = claudeChoice.value();
      const effort = chosen.claudeEffort || inheritedState.claudeEffort;
      fields.push(chosen.claudeModel || inheritedState.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'));
      if (effort && effort !== 'default') fields.push(t('推理 ', 'Effort ') + effort);
    }
    fields.push(inheritedState.outputDirectory || 'opencode-output');
    byId('conversation-effective').textContent = fields.join(' · ');
  }

  function inheritedEngineLabel() {
    claudeChoice.inherit(claudeSelection(inheritedState));
    byId('conversation-engine-inherit').textContent = t('继承上级 · ', 'Inherit · ') + engineName(inheritedEngine());
  }

  function showEngine(refreshModels = false) {
    inheritedEngineLabel();
    const selected = engine.value || inheritedEngine();
    const key = outputTokenKey(selected);
    byId('conversation-token-field').hidden = inheritedState[key] == null;
    if (currentLimitKey !== key) tokens.value = String(draftLimits[key] ?? '');
    currentLimitKey = key;
    tokens.placeholder = String(inheritedState[key] ?? '');
    opencode.hidden = selected !== 'opencode';
    claudeChoice.display(selected === 'claude', editing);
    if (selected === 'claude') claudeRequest = claudeChoice.load(panel, workspace || undefined, refreshModels);
    harness.inherit(dshSelection(inheritedState));
    harness.display(selected === 'dsh', editing);
    if (selected === 'dsh') harnessRequest = harness.load(panel, workspace || undefined, refreshModels);
    if (!opencode.hidden && (!catalogRequested || (refreshModels && !loading))) modelRequest = loadModels(refreshModels);
    modelChoice.setDisabled(editing || loading || opencode.hidden);
    showEffective();
  }

  async function loadModels(refreshModels) {
    const id = ++catalogId;
    catalogRequested = true;
    loading = true;
    feedback(modelNote, '正在读取会话模型…');
    try {
      const catalog = await request('opencode_list_models', {
        panel, ...(workspace && { workspace }), ...(refreshModels && { refresh: true }),
      });
      if (id !== catalogId) return;
      modelChoice.render(modelChoice.value(), catalog);
      if (workspace) rememberNames?.(workspace, catalog.names ?? {});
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
    const path = action === 'read' ? input.value.trim().toLowerCase() : conversationId;
    if (!path) return feedback(note, '请选择会话或输入会话 ID。', 'error');
    if (action === 'read' && !uuid.test(path)) return feedback(note, '会话 ID 须为有效 UUID。', 'error');
    const current = ++revision;
    const refresh = action === 'read' && (refreshModels || conversationId === path);
    if (action === 'read') {
      ++catalogId;
      harness.reset();
      claudeChoice.reset();
      catalogRequested = false;
      loading = false;
      editor.hidden = true;
    }
    const selection = modelChoice.value();
    const { claudeModel, claudeEffort } = claudeChoice.value();
    if (action === 'save' && claudeModel && !isClaudeModel(claudeModel)) {
      return feedback(note, 'Claude Code 模型标识无效。', 'error');
    }
    if (action === 'save' && Object.values(draftLimits).some((value) =>
      value != null && (!Number.isSafeInteger(value) || value <= 0))) {
      return feedback(note, '最大输出 Token 须为正整数，或留空继承上级。', 'error');
    }
    const overrides = action === 'save' ? {
      engine: engine.value || null,
      model: selection === inheritedModel ? null : selection,
      ...harness.value(),
      claudeModel, claudeEffort,
      ...draftLimits,
    } : undefined;
    const listed = action === 'read' ? conversations?.find((item) => item.conversationId === path) : undefined;
    const readWorkspace = listed?.workspace || (action !== 'read' ? workspace : '');
    setBusy(true);
    feedback(note, action === 'read' ? '正在读取会话配置…' : '正在保存…');
    try {
      const args = {
        panel, conversationId: path, action,
        ...(readWorkspace && { workspace: readWorkspace }),
        ...(overrides && { overrides }),
      };
      const state = await request('opencode_conversation', args);
      if (current !== revision) return;
      if (overrides && (state.overrides.engine ?? null) !== overrides.engine) throw new Error('引擎未保存，重载窗口后重试。');
      const settings = dshSelection(state.overrides);
      if (overrides && !sameDsh(settings, overrides)) throw new Error('Harness 设置未保存，重载窗口后重试。');
      if (overrides && !sameClaude(claudeSelection(state.overrides), overrides)) throw new Error('Claude Code 模型未保存。');
      if (overrides && Object.keys(draftLimits).some((key) => (state.overrides[key] ?? null) !== draftLimits[key])) {
        throw new Error('输出上限未保存，请重载后重试。');
      }
      conversationId = state.conversationId;
      workspace = state.workspace || workspace || '';
      title = state.title || title || '';
      input.value = conversationId;
      if (state.inherited) inheritedState = state.inherited;
      savedLimits = Object.fromEntries(outputTokenKeys.map((key) => [key, state.overrides[key] ?? null]));
      draftLimits = { ...savedLimits };
      currentLimitKey = undefined;
      const message = action === 'read' ? '' : state.saved ? '已保存，下次委托生效。' : '已恢复继承设置。';
      modelChoice.render(state.overrides.model ?? inheritedModel, action === 'read' ? { models: [] } : undefined);
      savedDsh = settings;
      savedClaude = claudeSelection(state.overrides);
      claudeChoice.render(savedClaude);
      harness.render(savedDsh);
      savedEngine = engine.value = state.overrides.engine ?? '';
      savedModel = state.overrides.model ?? null;
      if (state.effective) effective = state.effective;
      renderMeta();
      showEngine(refresh);
      editor.hidden = false;
      feedback(note, message);
      if (action !== 'read') {
        const listedState = { ...state };
        if (listedState.conversationId) renderOptions(listedState.conversationId);
        try { await options(current); } catch { /* Keep the saved state visible if list refresh fails. */ }
        if (current !== revision) return;
      }
    } catch (error) {
      if (current !== revision) return;
      if (action === 'read') editor.hidden = true;
      if (action === 'save') {
        harness.render(savedDsh);
        claudeChoice.render(savedClaude);
        if (claude && !claude.hidden) void claudeChoice.load(panel, workspace || undefined);
        showEffective();
      }
      feedback(note, error.message, 'error');
    } finally {
      if (current === revision) setBusy(false);
    }
  }

  function normalizeGlobal(value, model, defaults, limits = {}) {
    return {
      engine: value ?? 'opencode',
      model: model ?? '',
      dsh: dshSelection(defaults),
      claude: claudeSelection(limits),
      tokens: Object.fromEntries(outputTokenKeys.map((key) => [key, limits?.[key] ?? null])),
      enabled: limits?.enabled,
    };
  }

  function setGlobalSelection(value, model, defaults, limits = {}) {
    const next = normalizeGlobal(value, model, defaults, limits);
    const previous = globalCache;
    globalCache = next;
    if (!previous || !conversationId || editor.hidden) return;
    let changed = false;
    const update = (field, oldValue, newValue) => {
      if (oldValue === newValue) return;
      const current = inheritedState[field] ?? null;
      if (current === oldValue) {
        inheritedState[field] = newValue;
        changed = true;
      }
    };
    update('engine', previous.engine, next.engine);
    update('model', previous.model, next.model);
    update('dshModel', previous.dsh.dshModel, next.dsh.dshModel);
    update('dshEffort', previous.dsh.dshEffort, next.dsh.dshEffort);
    update('dshTeam', previous.dsh.dshTeam, next.dsh.dshTeam);
    update('claudeModel', previous.claude.claudeModel, next.claude.claudeModel);
    update('claudeEffort', previous.claude.claudeEffort, next.claude.claudeEffort);
    update('enabled', previous.enabled, next.enabled);
    for (const key of outputTokenKeys) update(key, previous.tokens[key], next.tokens[key]);
    if (changed) showEngine();
  }

  defaults.addEventListener('click', () => mode(false));
  scope.addEventListener('click', open);
  refresh.addEventListener('click', async () => {
    const current = revision;
    refresh.disabled = true;
    try {
      await options(current);
    } catch (error) {
      if (current === revision) feedback(note, error.message, 'error');
    } finally {
      if (current === revision) refresh.disabled = editing;
    }
  });
  engine.addEventListener('change', () => showEngine());
  tokens.addEventListener('input', () => {
    draftLimits[currentLimitKey] = tokens.validity?.badInput ? NaN : tokens.value === '' ? null : Number(tokens.value);
    showEffective();
  });
  input.addEventListener('input', () => {
    ++catalogId;
    harness.reset();
    claudeChoice.reset();
    loading = false;
    editor.hidden = true;
    conversationId = undefined;
    workspace = '';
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

  function resetEditor(id) {
    ++revision;
    ++catalogId;
    harness.reset();
    claudeChoice.reset();
    loading = false;
    catalogRequested = false;
    panel = id;
    conversationId = undefined;
    workspace = '';
    title = '';
    conversations = undefined;
    inheritedState = {};
    notes.clear();
    globalCache = undefined;
    input.value = '';
    editor.hidden = true;
    scope.setAttribute('aria-pressed', 'false');
    byId('conversation-settings').hidden = true;
    feedback(note, '');
    setBusy(false);
  }

  // A language change must not re-read the conversation or replace draft values.
  function relocalize() {
    if (conversations) renderOptions(list.value);
    harness.relocalize();
    claudeChoice.relocalize();
    modelChoice.relocalize();
    inheritedEngineLabel();
    if (conversationId && !editor.hidden) {
      renderMeta();
      showEffective();
    }
    for (const [element, { message, level }] of notes) feedback(element, message, level);
  }
  return { reset: resetEditor, setGlobalSelection, showGlobal: () => mode(false), relocalize };
}
