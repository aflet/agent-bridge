import { engineName, outputTokenKeys } from './engines.mjs';
import { t, isEnglish } from './i18n.mjs';
import { checkPresetAvailability, presetToConversationOverrides } from './preset-utils.mjs';

const byId = (id) => document.getElementById(id);
const overrideKeys = [
  'engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
  'paused', 'outputDirectory', ...outputTokenKeys,
];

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
  const undoButton = byId('session-undo');
  const note = byId('session-note');
  const presetPanel = byId('session-presets');
  const presetSelect = byId('session-preset-select');
  const presetApply = byId('session-preset-apply');
  const presetNote = byId('session-preset-note');

  let session;
  let proposal;
  let sourcePreset;
  let undo;
  let busy = false;
  let presets = [];
  let presetStatus;
  let status;
  let error;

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

  function selectedPreset() {
    return presets.find((item) => item.id === presetSelect.value);
  }

  function updatePresetControls() {
    presetSelect.disabled = busy || !presets.length;
    presetApply.disabled = busy || !selectedPreset();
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

  // Build the preview, confirmed patch and undo from exactly the same changed fields.
  function changes(actual, suggested) {
    const before = { overrides: {} };
    const after = { overrides: {} };
    const rows = [];
    function row(name, from, to) {
      const item = document.createElement('li');
      const label = document.createElement('strong');
      label.textContent = name;
      const comparison = document.createElement('span');
      comparison.className = 'session-change-values';
      comparison.textContent = from + ' → ' + to;
      item.append(label, comparison);
      rows.push(item);
    }
    for (const key of overrideKeys) {
      if (!suggested.reset && !Object.hasOwn(suggested, key)) continue;
      const normalize = value => key === 'paused' ? (value === true || null) : (value ?? null);
      const from = normalize(actual.overrides?.[key]);
      const to = normalize(suggested[key]);
      if (from === to) continue;
      before.overrides[key] = from;
      after.overrides[key] = to;
      row(describeOverrideKey(key), formatValue(key, from, actual), formatValue(key, to, actual));
    }
    if (Object.hasOwn(suggested, 'alias')) {
      const alias = [...(suggested.alias ?? '').trim()].slice(0, 80).join('');
      if (alias !== (actual.alias ?? '')) {
        before.alias = actual.alias ?? '';
        after.alias = alias;
        row(t('别名', 'Alias'), before.alias || t('无', 'None'), alias || t('无', 'None'));
      }
    }
    return { rows, before, after };
  }

  function render() {
    if (!session) return;
    const { conversation } = session;
    const effective = conversation.effective ?? {};
    const engine = effective.engine || 'opencode';
    const model = engine === 'claude' ? effective.claudeModel : engine === 'dsh' ? effective.dshModel : effective.model;
    workspaceEl.textContent = t('关联工作区：', 'Workspace: ') + (conversation.workspace || t('未记录工作区', 'No workspace'));
    if (!proposal && conversation.conversationId) {
      workspaceEl.textContent += t('\n会话编号：', '\nConversation ID: ') + conversation.conversationId;
    }
    byId('session-effective').textContent = [
      effective.enabled === false ? t('当前已暂停', 'Paused') : t('当前配置', 'Current settings'),
      engineName(engine), model || t('跟随引擎默认', 'Engine default'),
    ].join(' · ');
    badge.hidden = false;
    badge.textContent = proposal ? t('待确认 · 尚未生效', 'Pending · not applied yet')
      : undo ? t('已生效', 'Applied') : t('只读', 'View only');
    badge.dataset.level = proposal ? 'warning' : undo ? 'ok' : '';
    proposalBox.hidden = !proposal;
    proposalPresetSource.hidden = !sourcePreset;
    proposalPresetSource.textContent = sourcePreset ? t('来源预设：', 'Source preset: ') + (sourcePreset.name || sourcePreset.id) : '';
    const rows = proposal ? changes(conversation, proposal).rows : [];
    changesList.replaceChildren(...rows);
    proposalNote.textContent = rows.length ? t('以下建议尚未生效，确认后才会写入本会话。',
      'Confirm to apply these changes to this conversation.') : t('建议与当前配置相同。', 'The suggestion matches the current settings.');
    applyButton.disabled = busy || !rows.length || !session.sessionToken || !conversation.conversationId;
    cancelButton.disabled = busy;
    undoButton.hidden = !undo || Boolean(proposal);
    undoButton.disabled = busy;
    presetPanel.hidden = Boolean(proposal) || !presets.length;
    renderPresets();
    renderPresetNote();
    note.textContent = error || (busy ? t('正在处理…', 'Working…') : status ? t(...status) : '');
    note.hidden = !note.textContent;
    note.dataset.level = error ? 'error' : '';
  }

  function open(payload) {
    reset();
    session = { ...payload, conversation: payload.conversation ?? {} };
    presets = payload.presets ?? [];
    proposal = payload.proposedOverrides;
    sourcePreset = payload.proposedPreset;
    view.hidden = false;
    onViewChange?.(true);
    render();
  }

  async function previewPreset() {
    const preset = selectedPreset();
    if (!session || !preset || busy || proposal) return;
    const current = session;
    const { sessionToken, conversation: { workspace } } = current;
    busy = true;
    error = status = presetStatus = null;
    render();
    try {
      const catalog = await request('opencode_list_models', {
        sessionToken, engine: preset.engine, ...(workspace && { workspace }),
        ...(preset.engine === 'claude' && preset.claudeModel && { claudeModel: preset.claudeModel }),
      });
      if (session !== current) return;
      const availability = checkPresetAvailability(preset, catalog);
      if (!availability.available) {
        showPresetNote(availability.warning + ' 原有有效配置已保留。',
          availability.warningEn + ' Existing settings were kept.', 'warning');
        return;
      }
      proposal = presetToConversationOverrides(preset);
      sourcePreset = preset;
    } catch {
      if (session === current) showPresetNote('无法读取模型列表，原有配置已保留。',
        'Could not load models. Existing settings were kept.', 'warning');
    } finally {
      if (session === current) {
        busy = false;
        render();
      }
    }
  }

  // The only writes from chat are explicit confirmation and explicit undo.
  async function commit(revert) {
    if (!session || busy || (revert ? !undo || proposal : !proposal)) return;
    const current = session;
    const { sessionToken, conversation } = current;
    const { conversationId, workspace } = conversation;
    if (!sessionToken || !conversationId) return;
    const patch = revert ? null : changes(conversation, proposal);
    if (patch && !patch.rows.length) return;
    busy = true;
    error = status = null;
    render();
    try {
      const saved = await request('opencode_conversation', {
        sessionToken, action: 'save', conversationId, ...(workspace && { workspace }),
        ...(revert ? undo : patch.after),
      });
      if (current !== session) return;
      session.conversation = saved;
      undo = patch?.before;
      proposal = sourcePreset = null;
      status = revert ? ['已撤销修改。', 'Changes undone.']
        : ['已应用到本会话。执行前可带入已保存的会话配置。', 'Applied. Choose “Use saved chat settings” before a run.'];
    } catch (failure) {
      if (current === session) error = failure.message || String(failure);
    } finally {
      if (session === current) {
        busy = false;
        render();
      }
    }
  }

  applyButton.addEventListener('click', () => commit(false));
  undoButton.addEventListener('click', () => commit(true));
  cancelButton.addEventListener('click', () => {
    if (!proposal || busy) return;
    proposal = sourcePreset = error = null;
    status = ['已取消，未修改任何设置。', 'Cancelled. Nothing was changed.'];
    render();
  });
  presetSelect.addEventListener('change', updatePresetControls);
  presetApply.addEventListener('click', previewPreset);

  function reset() {
    session = proposal = sourcePreset = undo = status = error = presetStatus = null;
    busy = false;
    presets = [];
    presetSelect.value = '';
    view.hidden = proposalBox.hidden = presetPanel.hidden = undoButton.hidden = true;
    changesList.replaceChildren();
    onViewChange?.(false);
  }

  return { open, reset, relocalize: render };
}
