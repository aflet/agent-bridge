import { claudeEfforts, isClaudeModel } from './engines.mjs';
import { t } from './i18n.mjs';

const manual = ':custom';
const inheritMarker = '@inherit';
const level = id => ({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Xhigh', max: 'Max' })[id];

export function claudeSelection(state = {}) {
  return { claudeModel: state.claudeModel ?? null, claudeEffort: state.claudeEffort ?? null };
}

export function sameClaude(a, b) {
  return a.claudeModel === b.claudeModel && a.claudeEffort === b.claudeEffort;
}

export function claudePicker(scope, request, onChange) {
  const byId = id => document.getElementById(scope + '-claude-' + id);
  const group = document.getElementById(scope + '-claude');
  const model = byId('model');
  const custom = byId('custom');
  const info = byId('model-info');
  const effort = byId('effort');
  const refresh = byId('refresh');
  const note = byId('feedback');
  const scoped = scope !== 'execution';
  const conversation = scope === 'conversation' || scope === 'session';
  const inheritPrefix = () => conversation ? t('继承上级 · ', 'Inherit · ') : t('继承全局 · ', 'Inherit · ');
  const inheritName = () => conversation ? t('继承上级', 'Inherit') : t('继承全局', 'Inherit');
  let selected = claudeSelection();
  let inherited = claudeSelection();
  let editing = false, disabled = true, pending, target, catalog, failed;
  const value = () => ({ ...selected, ...(editing && { claudeModel: custom.value.trim() || null }) });
  const activeModel = () => {
    if (conversation && selected.claudeModel === '') return '';
    return selected.claudeModel || inherited.claudeModel;
  };
  const inheritSelected = () => conversation
    ? selected.claudeModel === null || selected.claudeModel === undefined
    : !selected.claudeModel;
  const followSelected = () => conversation && selected.claudeModel === '';

  function controls() {
    model.disabled = disabled;
    custom.hidden = !editing;
    custom.disabled = disabled || !editing;
    refresh.disabled = disabled || !!pending;
    refresh.setAttribute('aria-busy', String(!!pending));
    effort.disabled = disabled || !!pending || (!catalog?.efforts?.length && !selected.claudeEffort && !inherited.claudeEffort);
  }

  function draw() {
    const ids = new Set(catalog?.models ?? []);
    const current = selected.claudeModel;
    if (current) ids.add(current);
    const label = id => catalog?.names?.[id] || id;
    const follow = t('跟随 Claude Code 默认', 'Claude Code default');
    const fallback = scoped ? inheritPrefix() + (inherited.claudeModel || follow) : follow;
    const manualLabel = t('自定义模型 ID', 'Custom model ID');
    const options = [];
    if (conversation) {
      options.push(new Option(fallback, inheritMarker), new Option(follow, ''));
    } else {
      options.push(new Option(fallback, ''));
    }
    options.push(...Array.from(ids, id => new Option(label(id) === id ? id : label(id) + ' · ' + id, id)),
      new Option(manualLabel, manual));
    model.replaceChildren(...options);
    model.value = editing ? manual
      : conversation ? (current === null || current === undefined ? inheritMarker : current) : (current || '');
    const catalogDefault = catalog?.currentModel;
    const id = conversation
      ? (current === '' ? catalogDefault : (current || inherited.claudeModel || catalogDefault))
      : (current || inherited.claudeModel || catalogDefault);
    model.title = editing ? manualLabel
      : inheritSelected() ? fallback
        : followSelected() ? follow + (catalogDefault ? ' · ' + (label(catalogDefault) || catalogDefault) : '')
          : id || fallback;
    info.hidden = editing || !id;
    model.dataset.named = String(!info.hidden);
    if (!info.hidden) {
      const name = document.createElement('span');
      name.textContent = inheritSelected() ? (scoped ? inheritName() : follow)
        : followSelected() ? follow : label(id);
      const line = document.createElement('span');
      line.className = 'model-id';
      line.textContent = !current && label(id) !== id ? label(id) + ' · ' + id : id;
      info.replaceChildren(name, line);
    }
    const levels = new Set(catalog?.efforts || []);
    const choice = selected.claudeEffort;
    let message = '';
    if (pending) message = t('正在读取 Claude Code 模型和推理等级…', 'Loading Claude Code models and effort levels…');
    else if (failed) message = t('无法读取模型。请检查 Claude Code 和 ACP 适配器后刷新。', 'Check Claude Code and the ACP adapter, then refresh.');
    else if (catalog && choice && choice !== 'default' && !levels.has(choice)) {
      message = t('当前模型未列出已选等级，请重新选择。', 'This model does not list the saved effort. Choose another level.');
    } else if (catalog && !levels.size) {
      message = t('当前模型未提供可选的推理等级。', 'This model offers no effort levels.');
    }
    if (level(choice)) levels.add(choice);
    const base = t('模型默认', 'Model default');
    const currentLevel = catalog?.currentEffort;
    const defaultLabel = currentLevel ? base + ' · ' + level(currentLevel) : base;
    effort.replaceChildren(...(scoped ? [new Option(inheritPrefix() + (level(inherited.claudeEffort) || defaultLabel), '')] : []),
      new Option(defaultLabel, scoped ? 'default' : ''), ...Array.from(levels, id => new Option(level(id), id)));
    effort.value = choice || '';
    note.textContent = message;
    note.hidden = !message;
    note.dataset.level = pending ? '' : 'warning';
    controls();
  }

  function load(panel, workspace, force = false) {
    if (!panel) return;
    const claudeModel = activeModel();
    if (!force && target?.panel === panel && target.workspace === workspace && target.claudeModel === claudeModel) return pending;
    if (target?.workspace !== workspace) catalog = undefined;
    const current = target = { panel, workspace, claudeModel };
    failed = false;
    pending = request('opencode_list_models', { panel, engine: 'claude', ...(workspace && { workspace }),
      ...(claudeModel && { claudeModel }), ...(force && { refresh: true }) })
      .then(result => {
        if (current !== target) return;
        if (!Array.isArray(result.models) || !result.models.every(isClaudeModel) ||
            !Array.isArray(result.efforts) || !result.efforts.every(id => claudeEfforts.includes(id))) throw new Error();
        catalog = result;
      })
      .catch(() => { if (current === target) { failed = true; catalog = undefined; } })
      .finally(() => { if (current === target) { pending = undefined; draw(); } });
    draw();
    return pending;
  }

  function changeModel(id) {
    const inherit = conversation
      ? (id === inheritMarker || id === null || id === undefined)
      : (id === null || id === undefined || id === '');
    const nextModel = inherit ? null : id;
    selected = { claudeModel: nextModel, claudeEffort: inherit || !scoped ? null : 'default' };
    editing = false;
    draw();
    if (scoped && target) void load(target.panel, target.workspace);
    return onChange(selected);
  }

  model.addEventListener('change', () => {
    if (model.disabled) return;
    if (model.value !== manual) return changeModel(model.value);
    editing = true;
    custom.value = selected.claudeModel && selected.claudeModel !== '' ? selected.claudeModel : '';
    draw();
    custom.focus();
    custom.select();
  });
  custom.addEventListener('input', () => { if (scoped) onChange(); });
  custom.addEventListener('change', () => {
    if (custom.disabled) return;
    const id = custom.value.trim();
    if (id && !isClaudeModel(id)) {
      note.hidden = false;
      note.dataset.level = 'error';
      note.textContent = t('Claude Code 模型标识无效。', 'Invalid Claude Code model ID.');
      return;
    }
    if ((id || null) !== selected.claudeModel) return changeModel(id || null);
    editing = false;
    draw();
  });
  custom.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) custom.blur(); });
  effort.addEventListener('change', () => {
    if (effort.disabled) return;
    selected = { ...selected, claudeEffort: effort.value || null };
    return onChange(selected);
  });
  refresh.addEventListener('click', () => {
    if (!refresh.disabled && target) return load(target.panel, target.workspace, true);
  });

  return {
    value, load, relocalize: draw,
    render(state) {
      selected = claudeSelection(state);
      editing = false;
      draw();
    },
    inherit(state) {
      const next = claudeSelection(state);
      if (sameClaude(inherited, next)) return;
      inherited = next;
      draw();
    },
    display(visible, busy) {
      group.hidden = !visible;
      disabled = busy || !visible;
      controls();
    },
    reset() {
      target = pending = catalog = failed = undefined;
      selected = inherited = claudeSelection();
      editing = false;
      draw();
    },
  };
}
