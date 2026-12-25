import { t } from './i18n.mjs';

// A project can override a global model, while a global null follows Harness.
// Keep both kinds of default as an empty selection, never a snapshot of the ID.
export function dshModelPicker(scope, request, onChange, onDefaultTeam) {
  const byId = (id) => document.getElementById(scope + '-dsh-' + id);
  const model = byId('model');
  const info = byId('model-info');
  const refresh = byId('refresh');
  const feedback = byId('feedback');
  const scoped = scope !== 'execution';
  const conversationScope = scope === 'conversation' || scope === 'session';
  const inheritMarker = '@inherit';
  let target, pending, catalog, inherited;
  let failed = false;
  let disabled = true;

  function controls() {
    model.disabled = refresh.disabled = disabled || Boolean(pending);
    refresh.setAttribute('aria-busy', String(Boolean(pending)));
  }

  function selectionOf() {
    if (conversationScope) return model.value === inheritMarker ? null : model.value;
    return model.value || null;
  }

  function update() {
    const raw = model.value;
    const inheritSelected = conversationScope ? raw === inheritMarker : raw === '';
    const explicit = inheritSelected ? inherited : (raw || '');
    let message = '';
    if (pending) message = t('正在读取 Harness 模型…', 'Loading Harness models…');
    else if (failed) message = t('无法读取 Harness 模型，请检查配置后刷新。', 'Could not load Harness models. Check your configuration and refresh.');
    else if (catalog && explicit && !catalog.models.includes(explicit)) {
      message = t('所选模型未列出。已保留选择，请刷新或重新选择。', 'Selected model unavailable. Your selection was kept. Refresh or choose another model.');
    } else if (catalog && !catalog.models.length) {
      message = t('Harness 暂未列出可用模型。', 'Harness has no available models.');
    }
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.dataset.level = failed ? 'error' : message && !pending ? 'warning' : '';
    controls();
  }

  function displayName(id) {
    const name = catalog?.names?.[id];
    return typeof name === 'string' && name !== id ? name : '';
  }

  function describe(id) {
    const name = displayName(id);
    return name ? name + ' · ' + id : id;
  }

  function inheritLabel() {
    return conversationScope
      ? t('继承上级模型', 'Inherit from project or global')
      : scoped ? t('继承全局模型', 'Inherit global model') : t('跟随 Harness', 'Harness default');
  }

  function followLabel() {
    return t('跟随 Harness 默认', 'Harness default');
  }

  function render(selection, force = false) {
    const encoded = conversationScope
      ? (selection === null || selection === undefined ? inheritMarker : selection)
      : (selection ?? '');
    if (!force && model.value === encoded && model.childElementCount) return;
    const label = inheritLabel();
    const fallback = inherited || catalog?.defaultModel;
    const firstLabel = label + (fallback ? ' · ' + describe(fallback) : '');
    const ids = new Set(catalog?.models);
    const explicitValue = conversationScope
      ? (encoded === inheritMarker ? '' : encoded)
      : encoded;
    if (explicitValue) ids.add(explicitValue);
    const options = conversationScope
      ? [new Option(firstLabel, inheritMarker),
        new Option(followLabel() + (catalog?.defaultModel ? ' · ' + describe(catalog.defaultModel) : ''), '')]
      : [new Option(firstLabel, '')];
    model.replaceChildren(...options, ...Array.from(ids, (id) => new Option(describe(id), id)));
    model.value = encoded;
    const inheritSelected = conversationScope ? encoded === inheritMarker : encoded === '';
    const followSelected = conversationScope && encoded === '';
    const display = inheritSelected ? fallback : (encoded || catalog?.defaultModel || '');
    model.title = inheritSelected ? firstLabel
      : followSelected ? followLabel() + (catalog?.defaultModel ? ' · ' + describe(catalog.defaultModel) : '')
      : display ? describe(display) : label;
    model.dataset.named = String(Boolean(display));
    info.hidden = !display;
    info.replaceChildren();
    if (display) {
      const title = displayName(display);
      if (inheritSelected) info.append(label + (title ? ' · ' + title : ''));
      else if (followSelected) info.append(followLabel() + (title ? ' · ' + title : ''));
      else if (title) info.append(title);
      const slash = display.indexOf('/');
      const provider = document.createElement('b');
      provider.textContent = display.slice(0, slash);
      const line = document.createElement('span');
      line.className = 'model-id';
      line.append(provider, display.slice(slash));
      info.append(line);
    }
    update();
  }

  function reset() {
    target = pending = catalog = inherited = undefined;
    failed = false;
    render(null, true);
  }

  function load(panel, workspace, force = false) {
    if (!panel) return;
    if (target && (target.panel !== panel || target.workspace !== workspace)) reset();
    if (target && (pending || !force)) return pending;
    const current = target = { panel, engine: 'dsh', ...(workspace && { workspace }) };
    failed = false;
    pending = request('opencode_list_models', { ...current, ...(force && { refresh: true }) })
      .then((result) => {
        if (current !== target) return;
        if (!Array.isArray(result.models) ||
            result.models.some(id => typeof id !== 'string' || id.indexOf('/') < 1 || id.endsWith('/')) ||
            (result.defaultModel && !result.models.includes(result.defaultModel))) {
          failed = true;
        } else {
          catalog = result;
          onDefaultTeam?.(catalog.defaultTeam === true);
        }
      })
      .catch(() => { if (current === target) failed = true; })
      .finally(() => {
        if (current !== target) return;
        pending = undefined;
        render(selectionOf(), true);
      });
    update();
    return pending;
  }

  refresh.addEventListener('click', () => {
    if (!refresh.disabled && target) return load(target.panel, target.workspace, true);
  });
  model.addEventListener('change', () => {
    if (model.disabled) return;
    render(selectionOf(), true);
    return onChange({ dshModel: selectionOf() });
  });
  return {
    render, load, reset, value: selectionOf,
    inherit(id) {
      if (inherited === id) return;
      inherited = id;
      render(selectionOf(), true);
    },
    setDisabled(value) { disabled = value; controls(); },
    relocalize: () => render(selectionOf(), true),
  };
}
