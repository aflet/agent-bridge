import { inheritedModel, modelPicker } from './model-view.mjs';
import { engineName, outputTokenKey, outputTokenKeys } from './engines.mjs';
import { claudePicker, claudeSelection } from './claude-view.mjs';
import { dshPicker, dshSelection } from './dsh-view.mjs';
import { t, isEnglish } from './i18n.mjs';
import { renderEngineTip } from './engine-tip.mjs';
import { checkPresetAvailability, presetToConversationOverrides } from './preset-utils.mjs';

const byId = (id) => document.getElementById(id);
const presetErrors = new Map([
  ['最多保存 5 套命名预设。', 'You can save up to 5 named presets.'],
  ['已存在同名预设。', 'A preset with this name already exists.'],
  ['预设名称不能为空。', 'Enter a preset name.'],
  ['预设名称最多 40 个字。', 'Preset names can be up to 40 characters.'],
  ['找不到指定预设。', 'Preset not found.'],
  ['预设最大输出 Token 须为正整数或留空。', 'Max output tokens must be a positive whole number or left blank.'],
  ['预设执行引擎无效。', 'Invalid preset engine.'],
]);
const overrideKeys = [
  'engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
  'paused', 'outputDirectory', ...outputTokenKeys,
];

function cloneOverrides(source = {}) {
  return Object.fromEntries(overrideKeys.map((key) => [key, source?.[key] ?? null]));
}

function normalizePaused(overrides) {
  overrides.paused = overrides.paused === true ? true : null;
  return overrides;
}

export function sessionConfigView({ request, onViewChange }) {
  const view = byId('session-config-view');
  const badge = byId('session-config-badge');
  const workspaceEl = byId('session-config-workspace');
  const proposalBox = byId('session-config-proposal');
  const proposalNote = byId('session-config-proposal-note');
  const proposalPresetSource = byId('session-config-preset-source');
  const changesList = byId('session-config-changes');
  const applyButton = byId('session-config-apply');
  const cancelButton = byId('session-config-cancel');
  const editor = byId('session-config-editor');
  const hiddenBox = byId('session-config-hidden');
  const hiddenText = byId('session-config-hidden-text');
  const pruneHiddenButton = byId('session-config-prune-hidden');
  const engine = byId('session-engine');
  const paused = byId('session-paused');
  const aliasInput = byId('session-alias');
  const output = byId('session-output');
  const outputInherit = byId('session-output-inherit');
  const tokens = byId('session-output-tokens');
  const tokenField = byId('session-token-field');
  const opencode = byId('session-opencode');
  const modelNote = byId('session-model-note');
  const resetButton = byId('session-reset');
  const undoButton = byId('session-undo');
  const note = byId('session-note');
  const presetPanel = byId('session-presets');
  const presetSelect = byId('session-preset-select');
  const presetApply = byId('session-preset-apply');
  const presetNote = byId('session-preset-note');

  let currentToken = '';
  let conversation;
  let conversationId = '';
  let workspace = '';
  let pending = false;
  let proposedOverrides = null;
  let proposedPreset = null;
  let presets = [];
  let presetBusy = false;
  let loadingPresets = false;
  let presetStatus = null;
  let interactive = false;
  let undoSnapshot = null;
  let inheritedState = {};
  let effective = {};
  let hiddenOverrides = [];
  let savedEngine = null;
  let savedModel = null;
  let savedDsh = dshSelection();
  let savedClaude = claudeSelection();
  let savedPaused = false;
  let savedOutput = null;
  let savedAlias = '';
  let savedLimits = {};
  let draftLimits = {};
  let currentLimitKey;
  let loading = false;
  let catalogRequested = false;
  let catalogId = 0;
  let saveChain = Promise.resolve();
  let pendingToken = { key: null, value: undefined };
  const notes = new Map();

  function feedback(element, message, level) {
    notes.set(element, { message, level });
    element.textContent = message ? t(message, messages.get(message) ?? message) : '';
    element.dataset.level = level ?? '';
    element.hidden = !message;
  }

  const messages = new Map([
    ['正在读取模型…', 'Loading models…'],
    ['正在保存…', 'Saving…'],
    ['已保存，下次委托生效。', 'Saved. Applies to the next task.'],
    ['已应用到本会话，下次委托生效。', 'Applied. Applies to the next task.'],
    ['已恢复继承设置。', 'Restored inherited settings.'],
    ['已撤销修改。', 'Changes undone.'],
    ['已取消，未修改任何设置。', 'Cancelled. Nothing was changed.'],
    ['会话别名已更新。', 'Conversation alias updated.'],
    ['已清理其他引擎残留。', 'Removed other-engine leftovers.'],
    ['最大输出 Token 须为正整数，或留空继承上级。', 'Enter a positive whole number or leave blank to inherit from project or global.'],
  ]);

  function pickerRequest(name, args = {}) {
    if (name === 'opencode_list_models') {
      const { panel: _panel, ...rest } = args;
      return request(name, { sessionToken: currentToken, ...rest });
    }
    return request(name, args);
  }

  const modelChoice = modelPicker({
    scope: 'session',
    onChange: (selection) => {
      showEffective();
      if (interactive) void autoSave({ model: selection === inheritedModel ? null : selection });
    },
  });
  const harness = dshPicker('session', (changes) => {
    showEffective();
    if (interactive && changes && typeof changes === 'object' && Object.keys(changes).length) void autoSave(changes);
  }, pickerRequest);
  const claudeChoice = claudePicker('session', pickerRequest, (selection) => {
    showEffective();
    if (interactive && selection && typeof selection === 'object') {
      void autoSave({ claudeModel: selection.claudeModel, claudeEffort: selection.claudeEffort });
    }
  });

  function inheritedEngine() {
    return inheritedState.engine ?? 'opencode';
  }

  function updateOutputControls() {
    const inherit = outputInherit.checked;
    output.disabled = !interactive || inherit;
    output.placeholder = inherit ? (inheritedState.outputDirectory || 'opencode-output') : 'opencode-output';
  }

  function updateControls() {
    engine.disabled = !interactive;
    paused.disabled = !interactive;
    aliasInput.disabled = !interactive;
    outputInherit.disabled = !interactive;
    tokens.disabled = !interactive || editor.hidden;
    resetButton.disabled = !interactive || !conversationId;
    pruneHiddenButton.disabled = !interactive;
    undoButton.hidden = !undoSnapshot;
    undoButton.disabled = !interactive || !undoSnapshot;
    updateOutputControls();
    updatePresetControls();
  }

  function selectedPreset() {
    return presets.find((item) => item.id === presetSelect.value);
  }

  function updatePresetControls() {
    if (!presetSelect || !presetApply) return;
    const locked = !interactive || presetBusy || loadingPresets;
    presetSelect.disabled = locked || !presets.length;
    presetApply.disabled = locked || !selectedPreset();
  }

  function renderPresetNote() {
    if (!presetNote) return;
    if (!presetStatus) {
      presetNote.textContent = '';
      presetNote.dataset.level = '';
      presetNote.hidden = true;
      return;
    }
    presetNote.textContent = isEnglish() ? presetStatus.en : presetStatus.zh;
    presetNote.dataset.level = presetStatus.level || '';
    presetNote.hidden = false;
  }

  function showPresetNote(zh, en, level = '') {
    presetStatus = zh ? { zh, en, level } : null;
    renderPresetNote();
  }

  function renderPresets(selectId) {
    if (!presetSelect) return;
    const previous = selectId !== undefined ? selectId : presetSelect.value;
    const placeholder = new Option(presets.length
      ? t('选择预设…', 'Select a preset…')
      : t('暂无保存的预设', 'No saved presets'), '');
    presetSelect.replaceChildren(placeholder, ...presets.map((preset) => new Option(preset.name || preset.id, preset.id)));
    presetSelect.value = presets.some((preset) => preset.id === previous) ? previous : '';
    updatePresetControls();
  }

  async function loadPresets() {
    if (!currentToken) return;
    const token = currentToken;
    loadingPresets = true;
    updatePresetControls();
    try {
      const data = await request('opencode_preset', { sessionToken: token, action: 'list' });
      if (currentToken !== token) return;
      if (Array.isArray(data?.presets)) {
        presets = data.presets;
        renderPresets();
      }
    } catch { /* The inline card still works without a preset list. */ }
    finally {
      if (currentToken === token) {
        loadingPresets = false;
        updatePresetControls();
      }
    }
  }

  function renderProposalPreset() {
    if (!proposalPresetSource) return;
    if (proposedPreset && (proposedPreset.name || proposedPreset.id)) {
      proposalPresetSource.textContent = t('来源预设：', 'Source preset: ') + (proposedPreset.name || proposedPreset.id);
      proposalPresetSource.hidden = false;
    } else {
      proposalPresetSource.textContent = '';
      proposalPresetSource.hidden = true;
    }
  }

  async function applySelectedPreset() {
    const preset = selectedPreset();
    if (!preset) { showPresetNote('请先选择预设。', 'Select a preset first.', 'warning'); return; }
    if (!interactive || !currentToken || !conversationId || presetBusy) return;
    const targetId = conversationId;
    presetBusy = true;
    updateControls();
    showPresetNote('正在读取模型列表…', 'Loading models…');
    try {
      let catalog;
      try {
        catalog = await request('opencode_list_models', {
          sessionToken: currentToken, engine: preset.engine,
          ...(workspace && { workspace }),
          ...(preset.engine === 'claude' && preset.claudeModel ? { claudeModel: preset.claudeModel } : {}),
        });
      } catch {
        showPresetNote('无法读取模型列表，未应用预设，原有配置已保留。',
          'Could not load models. Preset not applied. Existing settings were kept.', 'warning');
        return;
      }
      if (conversationId !== targetId) {
        showPresetNote('会话已切换，未应用预设。', 'The conversation changed. Preset not applied.', 'warning');
        return;
      }
      const availability = checkPresetAvailability(preset, catalog);
      if (!availability.available) {
        showPresetNote(availability.warning + ' 原有有效配置已保留。',
          availability.warningEn + ' Existing settings were kept.', 'warning');
        return;
      }
      const state = await autoSave(presetToConversationOverrides(preset), { success: '已应用到本会话，下次委托生效。' });
      if (state) showPresetNote('已应用到本会话，下次委托生效。', 'Applied. Applies to the next task.', 'ok');
      else showPresetNote('应用预设失败，原有配置已保留。', 'Could not apply preset. Existing settings were kept.', 'error');
    } finally {
      presetBusy = false;
      updateControls();
    }
  }

  function describeOverrideKey(key) {
    switch (key) {
      case 'engine': return t('执行引擎', 'Engine');
      case 'paused': return t('暂停本会话委托', 'Pause conversation');
      case 'outputDirectory': return t('会话产物目录', 'Output folder');
      case 'model': return t('OpenCode 模型', 'OpenCode model');
      case 'opencodeMaxOutputTokens': return t('OpenCode Token 上限', 'OpenCode token limit');
      case 'dshModel': return t('Harness 模型', 'Harness model');
      case 'dshEffort': return t('Harness 推理等级', 'Harness effort');
      case 'dshTeam': return t('Harness 团队协作', 'Harness teams');
      case 'dshMaxOutputTokens': return t('Harness Token 上限', 'Harness token limit');
      case 'claudeModel': return t('Claude 模型', 'Claude model');
      case 'claudeEffort': return t('Claude 推理等级', 'Claude effort');
      case 'claudeMaxOutputTokens': return t('Claude Token 上限', 'Claude token limit');
      default: return key;
    }
  }

  function renderHiddenOverrides() {
    if (!hiddenOverrides.length) {
      hiddenBox.hidden = true;
      hiddenText.textContent = '';
      return;
    }
    hiddenBox.hidden = false;
    hiddenText.textContent = t('其他引擎保留的设置：', 'Settings kept for other engines: ') +
      hiddenOverrides.map(describeOverrideKey).join(' · ');
  }

  function renderWorkspace() {
    workspaceEl.textContent = t('关联工作区：', 'Workspace: ') + (workspace || t('未记录工作区', 'No workspace'));
  }

  function showEffective() {
    const selected = engine.value || inheritedEngine();
    renderEngineTip('session-engine-tip', selected);
    const status = pending
      ? t('待确认', 'Pending')
      : effective?.enabled ? t('当前生效', 'Active') : t('当前已暂停', 'Paused');
    const fields = [status, engineName(selected)];
    if (selected === 'opencode') {
      const value = modelChoice.value();
      const selection = value === inheritedModel ? inheritedState.model : value;
      if (selection !== undefined) fields.push(modelChoice.describe(selection || ''));
    }
    if (selected === 'dsh') fields.push(harness.describe(dshSelection(inheritedState)));
    if (selected === 'claude') {
      const chosen = claudeChoice.value();
      const effort = chosen.claudeEffort || inheritedState.claudeEffort;
      const model = chosen.claudeModel === null || chosen.claudeModel === undefined
        ? (inheritedState.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'))
        : (chosen.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'));
      fields.push(model);
      if (effort && effort !== 'default') fields.push(t('推理 ', 'Effort ') + effort);
    }
    const outputText = outputInherit.checked
      ? (inheritedState.outputDirectory || 'opencode-output')
      : (output.value.trim() || 'opencode-output');
    fields.push(outputText);
    byId('session-effective').textContent = fields.join(' · ');
  }

  function showEngine(refreshModels = false) {
    inheritedEngineLabel();
    const selected = engine.value || inheritedEngine();
    const key = outputTokenKey(selected);
    tokenField.hidden = inheritedState[key] == null;
    if (currentLimitKey !== key) tokens.value = draftLimits[key] == null ? '' : String(draftLimits[key]);
    currentLimitKey = key;
    tokens.placeholder = String(inheritedState[key] ?? '');
    opencode.hidden = selected !== 'opencode';
    const busy = !interactive;
    claudeChoice.display(selected === 'claude' && !editor.hidden, busy);
    if (selected === 'claude' && interactive) void claudeChoice.load('session', workspace || undefined, refreshModels);
    harness.inherit(dshSelection(inheritedState));
    harness.display(selected === 'dsh' && !editor.hidden, busy);
    if (selected === 'dsh' && interactive) void harness.load('session', workspace || undefined, refreshModels);
    if (!opencode.hidden && interactive && (!catalogRequested || (refreshModels && !loading))) void loadModels(refreshModels);
    modelChoice.setDisabled(busy || loading || opencode.hidden);
    updateControls();
    showEffective();
  }

  function inheritedEngineLabel() {
    claudeChoice.inherit(claudeSelection(inheritedState));
    byId('session-engine-inherit').textContent = t('继承上级 · ', 'Inherit · ') + engineName(inheritedEngine());
  }

  async function loadModels(refreshModels = false) {
    const id = ++catalogId;
    catalogRequested = true;
    loading = true;
    feedback(modelNote, '正在读取模型…');
    updateControls();
    try {
      const catalog = await request('opencode_list_models', {
        sessionToken: currentToken, ...(workspace && { workspace }), ...(refreshModels && { refresh: true }),
      });
      if (id !== catalogId) return;
      modelChoice.render(modelChoice.value(), catalog);
      showEffective();
      feedback(modelNote, '');
    } catch {
      if (id === catalogId) feedback(modelNote, '模型列表暂不可用，点击「读取」重试。', 'error');
    } finally {
      if (id === catalogId) {
        loading = false;
        modelChoice.setDisabled(!interactive || loading || opencode.hidden);
        updateControls();
      }
    }
  }

  function renderState(state, { refresh = false, message } = {}) {
    inheritedState = state.inherited ?? inheritedState;
    effective = state.effective ?? effective;
    hiddenOverrides = Array.isArray(state.hiddenOverrides) ? state.hiddenOverrides : [];
    const overrides = state.overrides ?? {};
    savedEngine = overrides.engine ?? null;
    savedModel = overrides.model !== null && overrides.model !== undefined ? overrides.model : null;
    savedDsh = dshSelection(overrides);
    savedClaude = claudeSelection(overrides);
    savedPaused = overrides.paused === true;
    savedOutput = overrides.outputDirectory !== null && overrides.outputDirectory !== undefined ? overrides.outputDirectory : null;
    savedAlias = typeof state.alias === 'string' ? state.alias : '';
    savedLimits = Object.fromEntries(outputTokenKeys.map((key) => [key, overrides[key] ?? null]));
    draftLimits = { ...savedLimits };
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    workspace = state.workspace || workspace || '';
    conversationId = state.conversationId || conversationId || '';
    engine.value = savedEngine ?? '';
    paused.checked = savedPaused;
    aliasInput.value = savedAlias;
    outputInherit.checked = savedOutput === null;
    output.value = savedOutput ?? '';
    modelChoice.render(savedModel ?? inheritedModel);
    harness.render(savedDsh);
    claudeChoice.render(savedClaude);
    renderWorkspace();
    renderHiddenOverrides();
    editor.hidden = false;
    showEngine(refresh);
    updateControls();
    if (message !== undefined) feedback(note, message);
  }

  function restoreSavedControls() {
    engine.value = savedEngine ?? '';
    paused.checked = savedPaused;
    aliasInput.value = savedAlias;
    outputInherit.checked = savedOutput === null;
    output.value = savedOutput ?? '';
    modelChoice.render(savedModel ?? inheritedModel);
    harness.render(savedDsh);
    claudeChoice.render(savedClaude);
    draftLimits = { ...savedLimits };
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    renderHiddenOverrides();
    showEngine(false);
    updateControls();
  }

  function enqueueSave(task) {
    const run = saveChain.then(task);
    saveChain = run.catch(() => {});
    return run;
  }

  function autoSave(patch, { alias: aliasValue, pruneHidden = false, success } = {}) {
    if (!currentToken || !conversationId) return Promise.resolve(undefined);
    const targetId = conversationId;
    return enqueueSave(async () => {
      if (conversationId !== targetId) return undefined;
      feedback(note, '正在保存…');
      try {
        const args = {
          sessionToken: currentToken, action: 'save', conversationId: targetId,
          ...(workspace && { workspace }),
          ...(patch !== undefined && { overrides: patch }),
          ...(aliasValue !== undefined && { alias: aliasValue }),
          ...(pruneHidden && { pruneHidden: true }),
        };
        const state = await request('opencode_conversation', args);
        conversation = state;
        if (conversationId !== targetId) return state;
        renderState(state, { message: success ?? (state.saved ? '已保存，下次委托生效。' : '已恢复继承设置。') });
        return state;
      } catch (error) {
        if (conversationId === targetId) {
          restoreSavedControls();
          feedback(note, error.message || String(error), 'error');
        }
        return undefined;
      }
    });
  }

  function visibleDefaults(state) {
    const overrides = state?.overrides ?? {};
    if (overrides.paused === true) return false;
    if (overrides.engine !== null && overrides.engine !== undefined) return false;
    if (overrides.outputDirectory !== null && overrides.outputDirectory !== undefined) return false;
    const engineId = state?.effective?.engine ?? (engine.value || inheritedEngine());
    const keys = engineId === 'opencode'
      ? ['model', outputTokenKey('opencode')]
      : engineId === 'dsh'
        ? ['dshModel', 'dshEffort', 'dshTeam', outputTokenKey('dsh')]
        : ['claudeModel', 'claudeEffort', outputTokenKey('claude')];
    return keys.every((key) => overrides[key] === null || overrides[key] === undefined);
  }

  function formatValue(key, value, context) {
    if (key === 'engine') return value
      ? engineName(value)
      : t('继承上级（', 'Inherit (') + engineName(context.inherited?.engine ?? 'opencode') + t('）', ')');
    if (key === 'model' || key === 'dshModel' || key === 'claudeModel') {
      if (value === null || value === undefined) return t('继承上级', 'Inherit');
      if (value === '') return t('跟随引擎默认', 'Engine default');
      return String(value);
    }
    if (key === 'dshEffort' || key === 'claudeEffort') {
      if (value === null || value === undefined) return t('继承上级', 'Inherit');
      if (value === 'default') return t('跟随引擎默认', 'Engine default');
      return String(value);
    }
    if (key === 'dshTeam') {
      if (value === null || value === undefined) return t('继承上级', 'Inherit');
      return value ? t('开启', 'On') : t('关闭', 'Off');
    }
    if (key === 'paused') return value === true ? t('已暂停', 'Paused') : t('未暂停', 'Active');
    if (key === 'outputDirectory') {
      if (value === null || value === undefined) return t('继承上级', 'Inherit');
      if (value === '') return t('默认目录 opencode-output', 'Default folder opencode-output');
      return String(value);
    }
    if (outputTokenKeys.includes(key)) {
      if (value === null || value === undefined) return t('继承上级', 'Inherit');
      return String(value);
    }
    return String(value ?? '');
  }

  function computeSuggested(actual, proposed) {
    const overrides = cloneOverrides(actual.overrides ?? {});
    if (proposed.reset === true) {
      for (const key of overrideKeys) overrides[key] = null;
    }
    for (const key of overrideKeys) {
      if (Object.hasOwn(proposed, key) && proposed[key] !== undefined) overrides[key] = proposed[key];
    }
    normalizePaused(overrides);
    const aliasIncluded = Object.hasOwn(proposed, 'alias') && proposed.alias !== undefined;
    const alias = aliasIncluded
      ? (typeof proposed.alias === 'string' ? [...proposed.alias.trim()].slice(0, 80).join('') : '')
      : (actual.alias ?? '');
    const enabled = actual.inherited?.enabled !== false && overrides.paused !== true;
    return {
      ...actual,
      overrides,
      alias,
      aliasIncluded,
      effective: { ...(actual.effective ?? {}), enabled },
    };
  }

  function renderChanges(actual, suggested, proposed) {
    const before = cloneOverrides(actual.overrides ?? {});
    normalizePaused(before);
    const after = cloneOverrides(suggested.overrides ?? {});
    normalizePaused(after);
    const items = [];
    for (const key of overrideKeys) {
      if (before[key] === after[key]) continue;
      const item = document.createElement('li');
      const label = document.createElement('strong');
      label.textContent = describeOverrideKey(key);
      const comparison = document.createElement('span');
      comparison.className = 'session-change-values';
      comparison.textContent = formatValue(key, before[key], actual) + ' → ' + formatValue(key, after[key], suggested);
      item.append(label, comparison);
      items.push(item);
    }
    const beforeAlias = actual.alias ?? '';
    if (beforeAlias !== suggested.alias || (proposed && Object.hasOwn(proposed, 'alias'))) {
      if (beforeAlias !== suggested.alias) {
        const item = document.createElement('li');
        const label = document.createElement('strong');
        label.textContent = t('别名', 'Alias');
        const comparison = document.createElement('span');
        comparison.className = 'session-change-values';
        comparison.textContent = (beforeAlias || t('无', 'None')) + ' → ' + (suggested.alias || t('无', 'None'));
        item.append(label, comparison);
        items.push(item);
      }
    }
    if (!items.length) {
      const item = document.createElement('li');
      item.textContent = t('建议与当前配置相同。', 'The suggestion matches the current settings.');
      items.push(item);
    }
    changesList.replaceChildren(...items);
  }

  function setBadge(text, level) {
    badge.textContent = text;
    badge.dataset.level = level ?? '';
    badge.hidden = false;
  }

  function open(payload = {}) {
    currentToken = payload.sessionToken || '';
    conversation = payload.conversation ?? {};
    conversationId = conversation.conversationId || '';
    workspace = conversation.workspace || '';
    proposedOverrides = payload.proposedOverrides ?? null;
    proposedPreset = payload.proposedPreset && typeof payload.proposedPreset === 'object' ? payload.proposedPreset : null;
    presets = Array.isArray(payload.presets) ? payload.presets : [];
    presetStatus = null;
    presetBusy = false;
    loadingPresets = false;
    pending = Boolean(proposedOverrides && typeof proposedOverrides === 'object');
    interactive = !pending;
    undoSnapshot = null;
    notes.clear();
    feedback(note, '');
    view.hidden = false;
    onViewChange?.(true);
    if (pending) {
      const suggested = computeSuggested(conversation, proposedOverrides);
      proposalBox.hidden = false;
      proposalNote.textContent = t(
        '以下建议尚未生效，确认后才会写入本会话。',
        'The suggestions below are not applied yet. Confirm to save them to this conversation.',
      );
      renderProposalPreset();
      renderChanges(conversation, suggested, proposedOverrides);
      applyButton.disabled = false;
      cancelButton.disabled = false;
      setBadge(t('待确认 · 尚未生效', 'Pending · not applied yet'), 'warning');
      renderState(suggested, { refresh: false, message: '' });
    } else {
      proposalBox.hidden = true;
      changesList.replaceChildren();
      undoButton.hidden = true;
      setBadge(t('已生效 · 自动保存', 'Active · autosaved'), 'ok');
      renderState(conversation, { refresh: true, message: '' });
    }
    if (presetPanel) presetPanel.hidden = pending;
    renderPresetNote();
    renderPresets();
    if (!Array.isArray(payload.presets)) void loadPresets();
  }

  async function applyProposal() {
    if (!pending || !proposedOverrides || !currentToken) return;
    const actual = conversation;
    const before = {
      overrides: cloneOverrides(actual.overrides ?? {}),
      alias: actual.alias ?? '',
    };
    normalizePaused(before.overrides);
    const suggested = computeSuggested(actual, proposedOverrides);
    applyButton.disabled = true;
    cancelButton.disabled = true;
    feedback(note, '正在保存…');
    try {
      const state = await request('opencode_conversation', {
        sessionToken: currentToken, action: 'save', conversationId,
        ...(workspace && { workspace }),
        overrides: suggested.overrides,
        ...(suggested.aliasIncluded && { alias: suggested.alias }),
      });
      conversation = state;
      undoSnapshot = before;
      pending = false;
      proposedOverrides = null;
      interactive = true;
      proposalBox.hidden = true;
      changesList.replaceChildren();
      if (presetPanel) presetPanel.hidden = false;
      applyButton.disabled = false;
      cancelButton.disabled = false;
      setBadge(t('已生效 · 自动保存', 'Active · autosaved'), 'ok');
      renderState(state, { refresh: true, message: '已应用到本会话，下次委托生效。' });
    } catch (error) {
      applyButton.disabled = false;
      cancelButton.disabled = false;
      feedback(note, error.message || String(error), 'error');
    }
  }

  function cancelProposal() {
    if (!pending) return;
    pending = false;
    proposedOverrides = null;
    proposedPreset = null;
    interactive = true;
    undoSnapshot = null;
    proposalBox.hidden = true;
    changesList.replaceChildren();
    if (presetPanel) presetPanel.hidden = false;
    setBadge(t('已生效 · 自动保存', 'Active · autosaved'), 'ok');
    renderState(conversation, { refresh: true, message: '已取消，未修改任何设置。' });
  }

  async function undoChanges() {
    if (!undoSnapshot || !currentToken) return;
    const snapshot = undoSnapshot;
    undoButton.disabled = true;
    feedback(note, '正在保存…');
    try {
      const state = await request('opencode_conversation', {
        sessionToken: currentToken, action: 'save', conversationId,
        ...(workspace && { workspace }),
        overrides: cloneOverrides(snapshot.overrides),
        alias: snapshot.alias,
      });
      conversation = state;
      undoSnapshot = null;
      renderState(state, { refresh: true, message: '已撤销修改。' });
    } catch (error) {
      undoButton.disabled = false;
      feedback(note, error.message || String(error), 'error');
    }
  }

  function resetConversation() {
    if (!interactive || !currentToken || !conversationId) return Promise.resolve();
    return enqueueSave(async () => {
      feedback(note, '正在保存…');
      try {
        const state = await request('opencode_conversation', {
          sessionToken: currentToken, action: 'reset', conversationId,
          ...(workspace && { workspace }),
        });
        conversation = state;
        renderState(state, { message: '已恢复继承设置。' });
      } catch (error) {
        restoreSavedControls();
        feedback(note, error.message || String(error), 'error');
      }
    });
  }

  function saveTokens() {
    if (!interactive || !currentLimitKey) return;
    const key = currentLimitKey;
    const value = draftLimits[key] ?? null;
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
      draftLimits[key] = savedLimits[key] ?? null;
      tokens.value = savedLimits[key] == null ? '' : String(savedLimits[key]);
      showEffective();
      feedback(note, '最大输出 Token 须为正整数，或留空继承上级。', 'error');
      return;
    }
    if (value === (savedLimits[key] ?? null)) return;
    if (pendingToken.key === key && pendingToken.value === value) return;
    pendingToken = { key, value };
    void autoSave({ [key]: value }).then(() => {
      if (pendingToken.key === key && pendingToken.value === value) pendingToken = { key: null, value: undefined };
    });
  }

  function saveOutput() {
    if (!interactive || outputInherit.checked) return;
    const value = output.value.trim();
    if (savedOutput !== null && savedOutput === value) return;
    void autoSave({ outputDirectory: value });
  }

  function saveAlias() {
    if (!interactive) return;
    const value = aliasInput.value.trim();
    if (value === savedAlias) return;
    void autoSave(undefined, { alias: value, success: '会话别名已更新。' });
  }

  applyButton.addEventListener('click', () => { void applyProposal(); });
  cancelButton.addEventListener('click', cancelProposal);
  undoButton.addEventListener('click', () => { void undoChanges(); });
  resetButton.addEventListener('click', () => { void resetConversation(); });
  presetSelect.addEventListener('change', () => { updatePresetControls(); });
  presetApply.addEventListener('click', () => { void applySelectedPreset(); });

  engine.addEventListener('change', () => {
    showEngine();
    void autoSave({ engine: engine.value || null }).then((state) => {
      if (!state) return;
      if ((engine.value || null) === null && (state.overrides?.engine ?? null) === null &&
          Array.isArray(state.hiddenOverrides) && state.hiddenOverrides.length && visibleDefaults(state)) {
        void autoSave({}, { pruneHidden: true, success: '已清理其他引擎残留。' });
      }
    });
  });
  paused.addEventListener('change', () => {
    showEffective();
    void autoSave({ paused: paused.checked ? true : null });
  });
  outputInherit.addEventListener('change', () => {
    updateOutputControls();
    showEffective();
    void autoSave({ outputDirectory: outputInherit.checked ? null : output.value.trim() });
  });
  output.addEventListener('blur', saveOutput);
  output.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveOutput();
    }
  });
  tokens.addEventListener('input', () => {
    draftLimits[currentLimitKey] = tokens.validity?.badInput ? NaN : tokens.value === '' ? null : Number(tokens.value);
    showEffective();
  });
  tokens.addEventListener('blur', saveTokens);
  tokens.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveTokens();
    }
  });
  aliasInput.addEventListener('blur', saveAlias);
  aliasInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveAlias();
    }
  });
  pruneHiddenButton.addEventListener('click', () => {
    if (!interactive) return;
    void autoSave({}, { pruneHidden: true, success: '已清理其他引擎残留。' });
  });

  function relocalize() {
    if (!view || view.hidden) return;
    renderWorkspace();
    renderHiddenOverrides();
    harness.relocalize();
    claudeChoice.relocalize();
    modelChoice.relocalize();
    inheritedEngineLabel();
    if (pending && proposedOverrides) {
      proposalNote.textContent = t(
        '以下建议尚未生效，确认后才会写入本会话。',
        'The suggestions below are not applied yet. Confirm to save them to this conversation.',
      );
      renderProposalPreset();
      renderChanges(conversation, computeSuggested(conversation, proposedOverrides), proposedOverrides);
      setBadge(t('待确认 · 尚未生效', 'Pending · not applied yet'), 'warning');
    } else {
      setBadge(t('已生效 · 自动保存', 'Active · autosaved'), 'ok');
    }
    renderPresets();
    renderPresetNote();
    showEffective();
    for (const [element, { message, level }] of notes) feedback(element, message, level);
  }

  function reset() {
    currentToken = '';
    conversation = undefined;
    conversationId = '';
    workspace = '';
    pending = false;
    proposedOverrides = null;
    proposedPreset = null;
    presets = [];
    presetBusy = false;
    loadingPresets = false;
    presetStatus = null;
    interactive = false;
    undoSnapshot = null;
    inheritedState = {};
    effective = {};
    hiddenOverrides = [];
    notes.clear();
    saveChain = Promise.resolve();
    catalogId++;
    loading = false;
    catalogRequested = false;
    if (view) view.hidden = true;
    if (editor) editor.hidden = true;
    if (proposalBox) proposalBox.hidden = true;
    if (changesList) changesList.replaceChildren();
    if (presetPanel) presetPanel.hidden = false;
    if (presetSelect) renderPresets('');
    if (proposalPresetSource) { proposalPresetSource.textContent = ''; proposalPresetSource.hidden = true; }
    if (presetNote) { presetNote.textContent = ''; presetNote.hidden = true; presetNote.dataset.level = ''; }
    if (note) feedback(note, '');
    onViewChange?.(false);
  }

  return { open, reset, relocalize };
}
