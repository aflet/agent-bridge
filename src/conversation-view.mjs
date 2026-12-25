import { inheritedModel, modelPicker } from './model-view.mjs';
import { engineName, outputTokenKey, outputTokenKeys } from './engines.mjs';
import { claudePicker, claudeSelection, sameClaude } from './claude-view.mjs';
import { dshPicker, dshSelection, sameDsh } from './dsh-view.mjs';
import { t, isEnglish } from './i18n.mjs';
import { renderEngineTip } from './engine-tip.mjs';
import { checkPresetAvailability, presetToConversationOverrides, presetToGlobalChanges } from './preset-utils.mjs';

const byId = (id) => document.getElementById(id);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const presetErrors = new Map([
  ['最多保存 5 套命名预设。', 'You can save up to 5 named presets.'],
  ['已存在同名预设。', 'A preset with this name already exists.'],
  ['预设名称不能为空。', 'Enter a preset name.'],
  ['预设名称最多 40 个字。', 'Preset names can be up to 40 characters.'],
  ['找不到指定预设。', 'Preset not found.'],
  ['预设最大输出 Token 须为正整数或留空。', 'Max output tokens must be a positive whole number or left blank.'],
  ['预设执行引擎无效。', 'Invalid preset engine.'],
  ['无效的 OpenCode 模型标识。', 'Invalid OpenCode model ID.'],
  ['无效的 Harness 模型标识。', 'Invalid Harness model ID.'],
  ['无效的 Harness 推理等级。', 'Invalid Harness effort level.'],
  ['无效的 Harness 团队设置。', 'Invalid Harness team setting.'],
  ['Claude Code 模型标识无效。', 'Invalid Claude Code model ID.'],
  ['无效的 Claude 推理等级。', 'Invalid Claude effort level.'],
]);
const messages = new Map([
  ['正在读取会话…', 'Loading conversations…'],
  ['正在读取会话配置…', 'Loading conversation…'],
  ['正在读取会话模型…', 'Loading conversation models…'],
  ['模型列表暂不可用，点击「读取」重试。', 'Model list unavailable. Select Load to try again.'],
  ['请选择会话或输入会话 ID。', 'Select a conversation or enter a conversation ID.'],
  ['会话 ID 须为有效 UUID。', 'Enter a valid conversation ID.'],
  ['最大输出 Token 须为正整数，或留空继承上级。', 'Enter a positive whole number or leave blank to inherit from project or global.'],
  ['正在保存…', 'Saving…'],
  ['正在读取会话列表…', 'Loading conversations…'],
  ['已保存，下次委托生效。', 'Saved. Applies to the next task.'],
  ['已恢复继承设置。', 'Restored inherited settings.'],
  ['会话别名已更新。', 'Conversation alias updated.'],
  ['已清理其他引擎残留。', 'Removed other-engine leftovers.'],
  ['已清理已归档残留。', 'Archived leftovers removed.'],
  ['正在清理…', 'Cleaning up…'],
  ['已应用到本会话，下次委托生效。', 'Applied. Applies to the next task.'],
  ['已应用到全局默认，下次委托生效。', 'Applied to global defaults. Applies to the next task.'],
  ['已保存预设。', 'Preset saved.'],
  ['已更新预设。', 'Preset updated.'],
  ['已重命名预设。', 'Preset renamed.'],
  ['已删除预设。', 'Preset removed.'],
]);

function emptySummary() {
  return { engine: null, model: null, paused: false, outputDirectory: null };
}

function summaryFromOverrides(overrides = {}) {
  const pick = (key) => overrides?.[key] !== null && overrides?.[key] !== undefined ? overrides[key] : null;
  let model = pick('model');
  if (model === null) model = pick('dshModel');
  if (model === null) model = pick('claudeModel');
  return {
    engine: pick('engine'),
    model,
    paused: overrides?.paused === true,
    outputDirectory: pick('outputDirectory'),
  };
}

export function conversationEditor(request, showFeedback, rememberNames, options = {}) {
  const scope = byId('scope-conversation');
  const defaults = byId('scope-global');
  const projectScope = byId('scope-project');
  const search = byId('conversation-search');
  const filter = byId('conversation-filter');
  const workspaceFilter = byId('conversation-workspace-filter');
  const list = byId('conversation-list');
  const refresh = byId('conversation-refresh');
  const pruneArchived = byId('conversation-prune-archived');
  const input = byId('conversation-id');
  const load = byId('conversation-load');
  const editor = byId('conversation-editor');
  const workspaceHint = byId('conversation-workspace');
  const aliasInput = byId('conversation-alias');
  const paused = byId('conversation-paused');
  const hiddenBox = byId('conversation-hidden-overrides');
  const hiddenText = byId('conversation-hidden-text');
  const pruneHiddenButton = byId('conversation-prune-hidden');
  const engine = byId('conversation-engine');
  const tokens = byId('conversation-output-tokens');
  const output = byId('conversation-output');
  const outputInherit = byId('conversation-output-inherit');
  const opencode = byId('conversation-opencode');
  const opencodeRefresh = byId('conversation-opencode-refresh');
  const modelChoice = modelPicker({
    scope: 'conversation',
    onChange: (selection) => {
      showEffective();
      void autoSave({ model: selection === inheritedModel ? null : selection });
    },
  });
  const modelNote = byId('conversation-model-note');
  const reset = byId('conversation-reset');
  const note = byId('conversation-note');
  const presetSelect = byId('conversation-preset-select');
  const presetApply = byId('conversation-preset-apply');
  const presetApplyGlobal = byId('conversation-preset-apply-global');
  const presetManager = byId('conversation-preset-manager');
  const presetName = byId('conversation-preset-name');
  const presetCreate = byId('conversation-preset-create');
  const presetRename = byId('conversation-preset-rename');
  const presetUpdate = byId('conversation-preset-update');
  const presetDelete = byId('conversation-preset-delete');
  const presetNote = byId('conversation-preset-note');

  let panel;
  let conversationId;
  let workspace = '';
  let title = '';
  let alias = '';
  let conversations;
  let inheritedState = {};
  let effective;
  let savedEngine = null;
  let savedModel = null;
  let savedDsh = dshSelection();
  let savedClaude = claudeSelection();
  let savedPaused = null;
  let savedOutput = null;
  let savedAlias = '';
  let savedLimits = {};
  let draftLimits = {};
  let currentLimitKey;
  let hiddenOverrides = [];
  let revision = 0;
  let catalogId = 0;
  let loading = false;
  let catalogRequested = false;
  let modelRequest;
  let harnessRequest;
  let claudeRequest;
  let reading = false;
  let listLoading = false;
  let resetting = false;
  let saveChain = Promise.resolve();
  let pendingToken = { key: null, value: undefined };
  let searchTerm = '';
  let filterMode = 'all';
  let workspaceQuery = '';
  let presets = [];
  let presetBusy = false;
  let loadingPresets = false;
  let presetRevision = 0;
  let presetStatus = null;
  const notes = new Map();

  function feedback(element, message, level) {
    notes.set(element, { message, level });
    showFeedback(element, t(message, messages.get(message) ?? message), level);
  }

  function inheritedEngine() {
    return inheritedState.engine ?? 'opencode';
  }

  function shortWorkspace(value) {
    if (!value) return t('未记录工作区', 'No workspace');
    return value.split(/[\\/]/).filter(Boolean).pop() || value;
  }

  function relativeTime(value) {
    if (!Number.isFinite(value) || value <= 0) return t('时间未知', 'Unknown time');
    const diff = Math.max(0, Date.now() - value);
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 1) return t('刚刚', 'Just now');
    if (minutes < 60) return t(minutes + ' 分钟前', minutes + ' min ago');
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t(hours + ' 小时前', hours + ' h ago');
    const days = Math.floor(hours / 24);
    return t(days + ' 天前', days + ' d ago');
  }

  function updateControls() {
    const busy = reading || listLoading || resetting;
    search.disabled = filter.disabled = workspaceFilter.disabled = refresh.disabled = pruneArchived.disabled = busy;
    input.disabled = load.disabled = busy;
    reset.disabled = busy || !conversationId || editor.hidden;
    pruneHiddenButton.disabled = busy;
    if (opencodeRefresh) opencodeRefresh.disabled = busy || editor.hidden || (engine.value || inheritedEngine()) !== 'opencode' || loading;
    updatePresetControls(busy);
  }

  function selectedPreset() {
    return presets.find((item) => item.id === presetSelect.value);
  }

  function updatePresetControls(busy = reading || listLoading || resetting) {
    const locked = busy || presetBusy || loadingPresets || editor.hidden;
    const selected = Boolean(selectedPreset());
    presetSelect.disabled = locked || !presets.length;
    presetName.disabled = busy || presetBusy;
    presetApply.disabled = locked || !conversationId || !selected;
    presetApplyGlobal.disabled = busy || presetBusy || loadingPresets || !selected;
    presetCreate.disabled = busy || presetBusy;
    presetRename.disabled = busy || presetBusy || !selected;
    presetUpdate.disabled = busy || presetBusy || !selected;
    presetDelete.disabled = busy || presetBusy || !selected;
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
    const previous = selectId !== undefined ? selectId : presetSelect.value;
    const placeholder = new Option(presets.length
      ? t('选择预设…', 'Select a preset…')
      : t('暂无保存的预设', 'No saved presets'), '');
    presetSelect.replaceChildren(placeholder, ...presets.map((preset) => new Option(preset.name || preset.id, preset.id)));
    presetSelect.value = presets.some((preset) => preset.id === previous) ? previous : '';
    updatePresetControls();
  }

  async function loadPresets() {
    if (!panel) return;
    const startPanel = panel;
    const startRevision = presetRevision;
    loadingPresets = true;
    updateControls();
    try {
      const data = await request('opencode_preset', { panel, action: 'list' });
      if (panel !== startPanel || presetRevision !== startRevision) return;
      if (!Array.isArray(data?.presets)) return;
      presets = data.presets;
      renderPresets();
    } catch { /* Preset store is optional until the sidebar can read it. */ }
    finally {
      if (panel === startPanel && presetRevision === startRevision) {
        loadingPresets = false;
        updateControls();
      }
    }
  }

  function currentPresetFields() {
    const selectedEngine = engine.value || inheritedEngine();
    const draft = { engine: selectedEngine };
    if (selectedEngine === 'opencode') {
      const value = modelChoice.value();
      const model = value === inheritedModel ? inheritedState.model : value;
      draft.model = typeof model === 'string' ? model : '';
    } else if (selectedEngine === 'dsh') {
      const local = harness.value();
      draft.dshModel = local.dshModel ?? inheritedState.dshModel ?? '';
      draft.dshEffort = local.dshEffort ?? inheritedState.dshEffort ?? 'default';
      draft.dshTeam = local.dshTeam ?? inheritedState.dshTeam ?? null;
      if (!draft.dshEffort) draft.dshEffort = 'default';
    } else {
      const local = claudeChoice.value();
      draft.claudeModel = local.claudeModel === null ? (inheritedState.claudeModel ?? '') : (local.claudeModel ?? '');
      draft.claudeEffort = local.claudeEffort === null ? (inheritedState.claudeEffort ?? 'default') : (local.claudeEffort ?? 'default');
      if (!draft.claudeEffort) draft.claudeEffort = 'default';
    }
    const key = outputTokenKey(selectedEngine);
    const tokens = draftLimits[key] ?? inheritedState[key] ?? null;
    draft.maxOutputTokens = Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
    return draft;
  }

  function presetFailure(error) {
    const message = error?.message || String(error);
    return { zh: message, en: presetErrors.get(message) ?? message };
  }

  function probePresetCatalog(preset) {
    return request('opencode_list_models', {
      panel, engine: preset.engine,
      ...(workspace && { workspace }),
      ...(preset.engine === 'claude' && preset.claudeModel ? { claudeModel: preset.claudeModel } : {}),
    });
  }

  async function applyPresetToConversation() {
    const preset = selectedPreset();
    if (!preset) { showPresetNote('请先选择预设。', 'Select a preset first.', 'warning'); return; }
    if (!panel || !conversationId || presetBusy) return;
    const targetId = conversationId;
    presetBusy = true;
    updateControls();
    showPresetNote('正在读取模型列表…', 'Loading models…');
    try {
      let catalog;
      try { catalog = await probePresetCatalog(preset); }
      catch {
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

  async function applyPresetToGlobal() {
    const preset = selectedPreset();
    if (!preset) { showPresetNote('请先选择预设。', 'Select a preset first.', 'warning'); return; }
    if (!panel || presetBusy) return;
    presetBusy = true;
    updateControls();
    showPresetNote('正在读取模型列表…', 'Loading models…');
    try {
      let catalog;
      try { catalog = await probePresetCatalog(preset); }
      catch {
        showPresetNote('无法读取模型列表，未应用预设，原有配置已保留。',
          'Could not load models. Preset not applied. Existing settings were kept.', 'warning');
        return;
      }
      const availability = checkPresetAvailability(preset, catalog);
      if (!availability.available) {
        showPresetNote(availability.warning + ' 原有有效配置已保留。',
          availability.warningEn + ' Existing settings were kept.', 'warning');
        return;
      }
      const state = await request('opencode_switch', { panel, ...presetToGlobalChanges(preset) });
      await options.onGlobalSynced?.(state);
      showPresetNote('已应用到全局默认，下次委托生效。', 'Applied to global defaults. Applies to the next task.', 'ok');
      if (conversationId && !editor.hidden) void syncActive();
    } catch (error) {
      const translated = presetFailure(error);
      showPresetNote(translated.zh, translated.en, 'error');
    } finally {
      presetBusy = false;
      updateControls();
    }
  }

  async function createPreset() {
    if (!panel || presetBusy) return;
    const name = presetName.value.trim();
    if (!name) { showPresetNote('请输入预设名称。', 'Enter a preset name.', 'warning'); return; }
    presetBusy = true;
    updateControls();
    try {
      const data = await request('opencode_preset', { panel, action: 'create', name, ...currentPresetFields() });
      if (Array.isArray(data?.presets)) presets = data.presets;
      const createdId = data?.preset?.id || '';
      renderPresets(createdId);
      presetName.value = selectedPreset()?.name || name;
      showPresetNote('已保存预设。', 'Preset saved.', 'ok');
    } catch (error) {
      const translated = presetFailure(error);
      showPresetNote(translated.zh, translated.en, 'error');
    } finally {
      presetBusy = false;
      updateControls();
    }
  }

  async function renamePreset() {
    const preset = selectedPreset();
    if (!preset) { showPresetNote('请先选择预设。', 'Select a preset first.', 'warning'); return; }
    if (!panel || presetBusy) return;
    const name = presetName.value.trim();
    if (!name) { showPresetNote('请输入预设名称。', 'Enter a preset name.', 'warning'); return; }
    presetBusy = true;
    updateControls();
    try {
      const data = await request('opencode_preset', { panel, action: 'update', id: preset.id, name });
      if (Array.isArray(data?.presets)) presets = data.presets;
      renderPresets(preset.id);
      presetName.value = data?.preset?.name || name;
      showPresetNote('已重命名预设。', 'Preset renamed.', 'ok');
    } catch (error) {
      const translated = presetFailure(error);
      showPresetNote(translated.zh, translated.en, 'error');
    } finally {
      presetBusy = false;
      updateControls();
    }
  }

  async function updatePreset() {
    const preset = selectedPreset();
    if (!preset) { showPresetNote('请先选择预设。', 'Select a preset first.', 'warning'); return; }
    if (!panel || presetBusy) return;
    presetBusy = true;
    updateControls();
    try {
      const data = await request('opencode_preset', { panel, action: 'update', id: preset.id, ...currentPresetFields() });
      if (Array.isArray(data?.presets)) presets = data.presets;
      renderPresets(preset.id);
      presetName.value = selectedPreset()?.name || preset.name;
      showPresetNote('已更新预设。', 'Preset updated.', 'ok');
    } catch (error) {
      const translated = presetFailure(error);
      showPresetNote(translated.zh, translated.en, 'error');
    } finally {
      presetBusy = false;
      updateControls();
    }
  }

  async function deletePreset() {
    const preset = selectedPreset();
    if (!preset) { showPresetNote('请先选择预设。', 'Select a preset first.', 'warning'); return; }
    if (!panel || presetBusy) return;
    presetBusy = true;
    updateControls();
    try {
      const data = await request('opencode_preset', { panel, action: 'remove', id: preset.id });
      if (Array.isArray(data?.presets)) presets = data.presets;
      const nextId = presets[0]?.id || '';
      renderPresets(nextId);
      presetName.value = selectedPreset()?.name || '';
      showPresetNote('已删除预设。', 'Preset removed.', 'ok');
    } catch (error) {
      const translated = presetFailure(error);
      showPresetNote(translated.zh, translated.en, 'error');
    } finally {
      presetBusy = false;
      updateControls();
    }
  }

  function mode(conversation) {
    defaults.setAttribute('aria-pressed', String(!conversation));
    projectScope.setAttribute('aria-pressed', 'false');
    scope.setAttribute('aria-pressed', String(conversation));
    byId('global-settings').hidden = conversation;
    byId('project-settings').hidden = true;
    byId('conversation-settings').hidden = !conversation;
  }

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = text;
    return element;
  }

  function makeBadge(text, level) {
    const element = node('span', 'badge', text);
    if (level) element.dataset.level = level;
    return element;
  }

  function describeOverrideKey(key) {
    switch (key) {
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
    if (!hiddenOverrides?.length) {
      hiddenBox.hidden = true;
      hiddenText.textContent = '';
      return;
    }
    hiddenBox.hidden = false;
    hiddenText.textContent = t('其他引擎保留的设置：', 'Settings kept for other engines: ') +
      hiddenOverrides.map(describeOverrideKey).join(' · ');
  }

  function renderList() {
    const all = Array.isArray(conversations) ? conversations : [];
    const workspaces = [...new Set(all.map((item) => item.workspace).filter(Boolean))];
    if (workspaceQuery && !workspaces.includes(workspaceQuery)) workspaceQuery = '';
    workspaceFilter.replaceChildren(new Option(t('全部工作区', 'All workspaces'), ''),
      ...workspaces.map((item) => new Option(item, item)));
    workspaceFilter.value = workspaceQuery;
    filter.value = filterMode;

    const sorted = all.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const recentId = sorted[0]?.conversationId;
    const term = searchTerm.trim().toLowerCase();
    const visible = sorted.filter((item) => {
      if (filterMode === 'saved' && !item.saved) return false;
      if (workspaceQuery && item.workspace !== workspaceQuery) return false;
      if (!term) return true;
      const haystack = [item.alias, item.title, item.workspace, item.conversationId]
        .filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(term);
    });
    if (!visible.length) {
      list.replaceChildren(node('p', 'conversation-empty muted', t('没有匹配的会话。', 'No matching conversations.')));
      return;
    }
    const cards = visible.map((item) => {
      const card = node('article', 'conversation-card');
      card.dataset.conversationId = item.conversationId;
      card.setAttribute('role', 'listitem');
      if (item.conversationId === conversationId) card.className += ' selected';
      if (item.conversationId === recentId) card.className += ' recent';
      const head = node('div', 'conversation-card-head');
      const titleEl = node('strong', 'conversation-title', item.alias || item.title || item.conversationId);
      titleEl.title = item.conversationId;
      head.append(titleEl);
      if (item.conversationId === recentId) head.append(makeBadge(t('最近活跃', 'Recent'), 'active'));
      if (item.archived) head.append(makeBadge(t('已归档', 'Archived'), 'warning'));
      if (item.saved) head.append(makeBadge(t('已配置', 'Configured'), 'active'));
      const badges = node('div', 'conversation-badges');
      const summary = item.overridesSummary ?? emptySummary();
      if (summary.engine) badges.append(makeBadge(engineName(summary.engine)));
      if (summary.model !== null && summary.model !== undefined) {
        badges.append(makeBadge(summary.model === '' ? t('默认模型', 'Default model') : summary.model));
      }
      if (summary.paused) badges.append(makeBadge(t('已暂停', 'Paused'), 'warning'));
      if (summary.outputDirectory !== null && summary.outputDirectory !== undefined) {
        badges.append(makeBadge(t('产物 ', 'Output ') + (summary.outputDirectory || 'opencode-output')));
      }
      if (item.hiddenOverrides?.length) {
        badges.append(makeBadge(t('其他引擎 ', 'Other engines ') + item.hiddenOverrides.length, 'warning'));
      }
      card.append(head);
      if (item.alias && item.title) card.append(node('p', 'conversation-subtitle muted', item.title));
      card.append(badges);
      const meta = [relativeTime(item.updatedAt), shortWorkspace(item.workspace), item.conversationId.slice(0, 8)]
        .filter(Boolean).join(' · ');
      card.append(node('p', 'conversation-meta muted', meta));
      const actions = node('div', 'conversation-card-actions');
      const openButton = node('button', 'utility', t('读取', 'Load'));
      openButton.type = 'button';
      openButton.addEventListener('click', () => {
        input.value = item.conversationId;
        return readConversation();
      });
      actions.append(openButton);
      if (item.saved) {
        const resetButton = node('button', 'utility', t('恢复继承', 'Use defaults'));
        resetButton.type = 'button';
        resetButton.addEventListener('click', (event) => {
          event?.stopPropagation?.();
          return resetFromList(item);
        });
        actions.append(resetButton);
      }
      card.append(actions);
      return card;
    });
    list.replaceChildren(...cards);
  }

  async function options(current) {
    const data = await request('opencode_conversation', { panel, action: 'list' });
    if (current !== revision) return;
    conversations = data.conversations ?? [];
    if (workspaceQuery && !conversations.some((item) => item.workspace === workspaceQuery)) workspaceQuery = '';
    renderList();
  }

  async function open() {
    const visible = !byId('conversation-settings').hidden;
    mode(true);
    if (visible) {
      if (conversationId) void syncActive();
      return;
    }
    void loadPresets();
    const current = ++revision;
    listLoading = true;
    updateControls();
    feedback(note, '正在读取会话列表…');
    try {
      await options(current);
      if (current === revision && conversationId && !editor.hidden) {
        await syncActive();
      }
    } catch (error) {
      if (current === revision) feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        listLoading = false;
        updateControls();
      }
    }
  }

  async function openConversation(id, workspaceValue) {
    const targetId = typeof id === 'string' ? id.trim().toLowerCase() : '';
    const targetWorkspace = typeof workspaceValue === 'string' ? workspaceValue.trim() : '';
    mode(true);
    void loadPresets();
    const current = ++revision;
    listLoading = true;
    updateControls();
    feedback(note, '正在读取会话列表…');
    try {
      await options(current);
      if (current !== revision) return;
      let target = targetId;
      let readWorkspace = targetWorkspace;
      if (!target) {
        const sorted = (Array.isArray(conversations) ? conversations : []).slice()
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const recent = sorted[0];
        if (!recent) {
          feedback(note, '');
          search.focus?.();
          return;
        }
        target = recent.conversationId;
        if (!readWorkspace) readWorkspace = recent.workspace || '';
      }
      if (target && !uuid.test(target)) {
        feedback(note, '会话 ID 须为有效 UUID。', 'error');
        return;
      }
      input.value = target;
      listLoading = false;
      updateControls();
      await readConversation(false, readWorkspace);
    } catch (error) {
      if (current === revision) feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        listLoading = false;
        updateControls();
      }
    }
  }

  function renderMeta() {
    workspaceHint.textContent = t('关联工作区：', 'Workspace: ') + (workspace || t('未记录工作区', 'No workspace'));
  }

  function updateOutputControls() {
    const inherit = outputInherit.checked;
    output.disabled = inherit || reading || listLoading || resetting;
    output.placeholder = inherit ? (inheritedState.outputDirectory || 'opencode-output') : 'opencode-output';
  }

  function currentLocalOverrides() {
    const selection = modelChoice.value();
    return {
      engine: engine.value || null,
      model: selection === inheritedModel ? null : selection,
      dsh: harness.value(),
      claude: claudeChoice.value(),
      paused: paused.checked ? true : null,
      outputDirectory: outputInherit.checked ? null : output.value.trim(),
    };
  }

  function isDirty() {
    const local = currentLocalOverrides();
    return local.engine !== savedEngine || local.model !== savedModel ||
      !sameDsh(local.dsh, savedDsh) || !sameClaude(local.claude, savedClaude) ||
      local.paused !== savedPaused || local.outputDirectory !== savedOutput ||
      outputTokenKeys.some((key) => (draftLimits[key] ?? null) !== (savedLimits[key] ?? null));
  }

  function showEffective() {
    const selected = engine.value || inheritedEngine();
    renderEngineTip('conversation-engine-tip', selected);
    const pending = isDirty();
    const text = pending ? t('待保存', 'Unsaved') : effective?.enabled ? t('当前生效', 'Active') : t('当前已暂停', 'Paused');
    const fields = [text, engineName(selected)];
    if (selected === 'opencode') {
      const modelValue = modelChoice.value();
      const selection = modelValue === inheritedModel ? inheritedState.model : modelValue;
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
    if (currentLimitKey !== key) tokens.value = draftLimits[key] == null ? '' : String(draftLimits[key]);
    currentLimitKey = key;
    tokens.placeholder = String(inheritedState[key] ?? '');
    tokens.disabled = editor.hidden;
    opencode.hidden = selected !== 'opencode';
    const busy = editor.hidden || reading || listLoading;
    claudeChoice.display(selected === 'claude', busy);
    if (selected === 'claude') claudeRequest = claudeChoice.load(panel, workspace || undefined, refreshModels);
    harness.inherit(dshSelection(inheritedState));
    harness.display(selected === 'dsh', busy);
    if (selected === 'dsh') harnessRequest = harness.load(panel, workspace || undefined, refreshModels);
    if (!opencode.hidden && (!catalogRequested || (refreshModels && !loading))) modelRequest = loadModels(refreshModels);
    modelChoice.setDisabled(busy || loading || opencode.hidden);
    if (opencodeRefresh) opencodeRefresh.disabled = busy || loading || opencode.hidden;
    updateOutputControls();
    updateControls();
    showEffective();
  }

  async function loadModels(refreshModels = false) {
    const id = ++catalogId;
    catalogRequested = true;
    loading = true;
    feedback(modelNote, '正在读取会话模型…');
    updateControls();
    try {
      const catalog = await request('opencode_list_models', {
        panel, ...(workspace && { workspace }), ...(refreshModels && { refresh: true }),
      });
      if (id !== catalogId) return;
      modelChoice.render(modelChoice.value(), catalog);
      if (workspace) rememberNames?.(workspace, catalog.names ?? {});
      showEffective();
      feedback(modelNote, '');
      if (opencodeRefresh) opencodeRefresh.disabled = editor.hidden || loading || opencode.hidden;
    } catch {
      if (id === catalogId) feedback(modelNote, '模型列表暂不可用，点击「读取」重试。', 'error');
    } finally {
      if (id === catalogId) {
        loading = false;
        modelChoice.setDisabled(editor.hidden || reading || opencode.hidden);
        updateControls();
      }
    }
  }

  function clearActiveState() {
    conversationId = undefined;
    workspace = '';
    title = '';
    alias = '';
    aliasInput.value = '';
    editor.hidden = true;
    effective = undefined;
    inheritedState = {};
    hiddenOverrides = [];
    savedEngine = null;
    savedModel = null;
    savedDsh = dshSelection();
    savedClaude = claudeSelection();
    savedPaused = null;
    savedOutput = null;
    savedAlias = '';
    savedLimits = {};
    draftLimits = {};
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    engine.value = '';
    paused.checked = false;
    outputInherit.checked = true;
    output.value = '';
    tokens.value = '';
    harness.reset();
    claudeChoice.reset();
    modelChoice.render(inheritedModel, { models: [] });
    hiddenBox.hidden = true;
    hiddenText.textContent = '';
  }

  function updateListEntry(state) {
    if (!Array.isArray(conversations) || !state?.conversationId) return;
    let item = conversations.find((entry) => entry.conversationId === state.conversationId);
    if (!item) {
      item = {
        conversationId: state.conversationId, workspace: state.workspace || '', title: state.title || '',
        alias: state.alias || '', updatedAt: state.updatedAt || Date.now(), saved: state.saved === true,
        hiddenOverrides: state.hiddenOverrides || [], overridesSummary: state.overridesSummary || summaryFromOverrides(state.overrides),
        archived: state.archived === true, pinned: state.pinned === true, runState: state.runState || '', updateTime: state.updateTime ?? null,
      };
      conversations.push(item);
    } else {
      item.saved = state.saved === true;
      item.alias = state.alias ?? '';
      if (state.title) item.title = state.title;
      if (state.workspace) item.workspace = state.workspace;
      item.hiddenOverrides = state.hiddenOverrides || [];
      item.overridesSummary = state.overridesSummary || summaryFromOverrides(state.overrides);
      if (state.archived !== undefined) item.archived = state.archived;
      if (state.pinned !== undefined) item.pinned = state.pinned;
      if (state.runState !== undefined) item.runState = state.runState;
      if (state.updateTime !== undefined) item.updateTime = state.updateTime;
      if (Number.isFinite(state.updatedAt)) item.updatedAt = Math.max(item.updatedAt || 0, state.updatedAt);
    }
    renderList();
  }

  function applyState(state, { refreshModels = false, message, fromSync = false } = {}) {
    conversationId = state.conversationId || conversationId;
    workspace = state.workspace || workspace || '';
    title = state.title || title || '';
    alias = typeof state.alias === 'string' ? state.alias : '';
    savedAlias = alias;
    aliasInput.value = alias;
    if (state.inherited) inheritedState = state.inherited;
    effective = state.effective || effective || {};
    hiddenOverrides = Array.isArray(state.hiddenOverrides) ? state.hiddenOverrides : [];
    const rawOverrides = state.overrides ?? {};
    savedEngine = rawOverrides.engine ?? null;
    savedModel = rawOverrides.model !== null && rawOverrides.model !== undefined ? rawOverrides.model : null;
    savedDsh = dshSelection(rawOverrides);
    savedClaude = claudeSelection(rawOverrides);
    savedPaused = rawOverrides.paused === true ? true : null;
    savedOutput = rawOverrides.outputDirectory !== null && rawOverrides.outputDirectory !== undefined
      ? rawOverrides.outputDirectory : null;
    savedLimits = Object.fromEntries(outputTokenKeys.map((key) => [key, rawOverrides[key] ?? null]));
    draftLimits = { ...savedLimits };
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    engine.value = savedEngine ?? '';
    paused.checked = savedPaused;
    outputInherit.checked = savedOutput === null;
    output.value = savedOutput ?? '';
    modelChoice.render(savedModel ?? inheritedModel);
    harness.render(savedDsh);
    claudeChoice.render(savedClaude);
    editor.hidden = false;
    if (conversationId) input.value = conversationId;
    renderMeta();
    renderHiddenOverrides();
    updateListEntry(state);
    showEngine(refreshModels);
    updateControls();
    if (message !== undefined) feedback(note, message);
    if (fromSync) renderList();
    else renderList();
  }

  function restoreSavedControls() {
    engine.value = savedEngine ?? '';
    modelChoice.render(savedModel ?? inheritedModel);
    harness.render(savedDsh);
    claudeChoice.render(savedClaude);
    paused.checked = savedPaused;
    outputInherit.checked = savedOutput === null;
    output.value = savedOutput ?? '';
    aliasInput.value = savedAlias;
    draftLimits = { ...savedLimits };
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    renderHiddenOverrides();
    showEngine(false);
  }

  function enqueueSave(task) {
    const run = saveChain.then(task);
    saveChain = run.catch(() => {});
    return run;
  }

  function autoSave(patch, { alias: aliasValue, pruneHidden = false, success } = {}) {
    if (!panel || !conversationId) return Promise.resolve(undefined);
    const targetId = conversationId;
    const targetRevision = revision;
    return enqueueSave(async () => {
      if (!panel || conversationId !== targetId) return undefined;
      feedback(note, '正在保存…');
      try {
        const args = {
          panel, action: 'save', conversationId: targetId,
          ...(workspace && { workspace }),
          ...(patch !== undefined && { overrides: patch }),
          ...(aliasValue !== undefined && { alias: aliasValue }),
          ...(pruneHidden && { pruneHidden: true }),
        };
        const state = await request('opencode_conversation', args);
        updateListEntry(state);
        if (revision !== targetRevision || conversationId !== targetId) return state;
        const fallback = state.saved ? '已保存，下次委托生效。' : '已恢复继承设置。';
        applyState(state, { message: success ?? fallback });
        return state;
      } catch (error) {
        if (revision === targetRevision && conversationId === targetId) {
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

  async function readConversation(refreshModels = false, overrideWorkspace) {
    const raw = input.value.trim().toLowerCase();
    if (!raw) return feedback(note, '请选择会话或输入会话 ID。', 'error');
    if (!uuid.test(raw)) return feedback(note, '会话 ID 须为有效 UUID。', 'error');
    const listed = conversations?.find((item) => item.conversationId === raw);
    const readWorkspace = (typeof overrideWorkspace === 'string' && overrideWorkspace.trim()) || listed?.workspace || '';
    const current = ++revision;
    ++catalogId;
    // Clear the previous conversation before switching so no stale workspace,
    // title or alias can leak into the next one while its read is in flight.
    clearActiveState();
    catalogRequested = false;
    loading = false;
    reading = true;
    updateControls();
    feedback(note, '正在读取会话配置…');
    try {
      const state = await request('opencode_conversation', {
        panel, action: 'read', conversationId: raw,
        ...(readWorkspace && { workspace: readWorkspace }),
      });
      if (current !== revision) return;
      reading = false;
      applyState(state, { refreshModels, message: '' });
      feedback(note, '');
    } catch (error) {
      if (current !== revision) return;
      editor.hidden = true;
      feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        reading = false;
        updateControls();
      }
    }
  }

  function resetConversation() {
    if (!panel || !conversationId) return Promise.resolve();
    const targetId = conversationId;
    const targetRevision = revision;
    return enqueueSave(async () => {
      if (conversationId !== targetId) return;
      feedback(note, '正在保存…');
      try {
        const state = await request('opencode_conversation', {
          panel, action: 'reset', conversationId: targetId, ...(workspace && { workspace }),
        });
        updateListEntry(state);
        if (revision !== targetRevision || conversationId !== targetId) return;
        applyState(state, { message: '已恢复继承设置。' });
      } catch (error) {
        if (revision === targetRevision && conversationId === targetId) {
          restoreSavedControls();
          feedback(note, error.message || String(error), 'error');
        }
      }
    });
  }

  async function resetFromList(item) {
    if (!panel || resetting) return;
    resetting = true;
    updateControls();
    feedback(note, '正在保存…');
    try {
      const state = await request('opencode_conversation', {
        panel, action: 'reset', conversationId: item.conversationId,
        ...(item.workspace && { workspace: item.workspace }),
      });
      if (conversationId === item.conversationId && !editor.hidden) {
        applyState(state, { message: '已恢复继承设置。' });
      } else {
        updateListEntry(state);
        renderList();
        feedback(note, '已恢复继承设置。');
      }
    } catch (error) {
      feedback(note, error.message || String(error), 'error');
    } finally {
      resetting = false;
      updateControls();
    }
  }

  function syncActive() {
    if (!panel || !conversationId) return Promise.resolve();
    const targetId = conversationId;
    return enqueueSave(async () => {
      if (!panel || conversationId !== targetId) return;
      try {
        const state = await request('opencode_conversation', {
          panel, action: 'read', conversationId: targetId, ...(workspace && { workspace }),
        });
        if (conversationId !== targetId) return;
        applyState(state, { fromSync: true });
      } catch { /* Silent refresh must not disturb an open editor. */ }
    });
  }

  function saveTokens() {
    if (!currentLimitKey || editor.hidden) return;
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
    if (editor.hidden || outputInherit.checked) return;
    const value = output.value.trim();
    if (savedOutput !== null && savedOutput === value) return;
    void autoSave({ outputDirectory: value });
  }

  function saveAlias() {
    if (editor.hidden) return;
    const value = aliasInput.value.trim();
    if (value === savedAlias) return;
    void autoSave(undefined, { alias: value, success: '会话别名已更新。' });
  }

  const harness = dshPicker('conversation', (changes) => {
    showEffective();
    if (changes && typeof changes === 'object' && Object.keys(changes).length) void autoSave(changes);
  }, request);
  const claudeChoice = claudePicker('conversation', request, (selection) => {
    showEffective();
    if (selection && typeof selection === 'object') {
      void autoSave({ claudeModel: selection.claudeModel, claudeEffort: selection.claudeEffort });
    }
  });

  defaults.addEventListener('click', () => mode(false));
  scope.addEventListener('click', () => open());

  search.addEventListener('input', () => {
    searchTerm = search.value ?? '';
    renderList();
  });
  filter.addEventListener('change', () => {
    filterMode = filter.value === 'saved' ? 'saved' : 'all';
    renderList();
  });
  workspaceFilter.addEventListener('change', () => {
    workspaceQuery = workspaceFilter.value ?? '';
    renderList();
  });

  refresh.addEventListener('click', async () => {
    if (listLoading) return;
    const current = revision;
    listLoading = true;
    updateControls();
    feedback(note, '正在读取会话列表…');
    try {
      await options(current);
      if (current === revision) feedback(note, '');
    } catch (error) {
      if (current === revision) feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        listLoading = false;
        updateControls();
      }
    }
  });

  pruneArchived.addEventListener('click', async () => {
    if (pruneArchived.disabled) return;
    const current = revision;
    listLoading = true;
    updateControls();
    feedback(note, '正在清理…');
    try {
      const data = await request('opencode_conversation', { panel, action: 'prune_archived' });
      if (current !== revision) return;
      conversations = data.conversations ?? conversations ?? [];
      renderList();
      feedback(note, '已清理已归档残留。');
      const removed = data.conversationIds ?? [];
      if (conversationId && removed.includes(conversationId)) void syncActive();
    } catch (error) {
      if (current === revision) feedback(note, error.message || String(error), 'error');
    } finally {
      listLoading = false;
      updateControls();
    }
  });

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

  aliasInput.addEventListener('blur', saveAlias);
  aliasInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveAlias();
    }
  });

  paused.addEventListener('change', () => {
    showEffective();
    void autoSave({ paused: paused.checked ? true : null });
  });

  opencodeRefresh.addEventListener('click', () => {
    if (!opencodeRefresh.disabled) void loadModels(true);
  });

  reset.addEventListener('click', () => { void resetConversation(); });
  pruneHiddenButton.addEventListener('click', () => {
    if (!conversationId) return;
    void autoSave({}, { pruneHidden: true, success: '已清理其他引擎残留。' });
  });

  input.addEventListener('input', () => {
    if (note.dataset?.level === 'error') feedback(note, '');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !load.disabled) void readConversation();
  });
  load.addEventListener('click', () => { void readConversation(); });

  presetSelect.addEventListener('change', () => {
    const preset = selectedPreset();
    presetName.value = preset?.name ?? '';
    updatePresetControls();
  });
  presetApply.addEventListener('click', () => { void applyPresetToConversation(); });
  presetApplyGlobal.addEventListener('click', () => { void applyPresetToGlobal(); });
  presetCreate.addEventListener('click', () => { void createPreset(); });
  presetRename.addEventListener('click', () => { void renamePreset(); });
  presetUpdate.addEventListener('click', () => { void updatePreset(); });
  presetDelete.addEventListener('click', () => { void deletePreset(); });

  function resetEditor(id) {
    ++revision;
    ++catalogId;
    ++presetRevision;
    saveChain = Promise.resolve();
    harness.reset();
    claudeChoice.reset();
    loading = false;
    catalogRequested = false;
    reading = false;
    listLoading = false;
    resetting = false;
    presetBusy = false;
    loadingPresets = false;
    presets = [];
    presetStatus = null;
    panel = id;
    conversations = undefined;
    inheritedState = {};
    effective = undefined;
    hiddenOverrides = [];
    notes.clear();
    notes.delete(note);
    clearActiveState();
    input.value = '';
    searchTerm = '';
    search.value = '';
    filterMode = 'all';
    filter.value = 'all';
    workspaceQuery = '';
    workspaceFilter.replaceChildren(new Option(t('全部工作区', 'All workspaces'), ''));
    workspaceFilter.value = '';
    list.replaceChildren();
    scope.setAttribute('aria-pressed', 'false');
    byId('conversation-settings').hidden = true;
    presetManager.open = false;
    presetName.value = '';
    renderPresets('');
    renderPresetNote();
    feedback(note, '');
    updateControls();
  }

  // A language change must not re-read the conversation or replace draft values.
  function relocalize() {
    if (conversations) renderList();
    harness.relocalize();
    claudeChoice.relocalize();
    modelChoice.relocalize();
    inheritedEngineLabel();
    if (conversationId && !editor.hidden) {
      renderMeta();
      renderHiddenOverrides();
      updateOutputControls();
      showEffective();
    }
    renderPresets();
    renderPresetNote();
    for (const [element, { message, level }] of notes) feedback(element, message, level);
  }

  return { reset: resetEditor, relocalize, syncActive, open, openConversation, locateRecent: () => openConversation() };
}
