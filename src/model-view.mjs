export const inheritedModel = '@inherit';

const levelNames = new Map([
  ['none', '无'], ['minimal', '极低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '超高'], ['max', '最大'], ['thinking', '思考'],
]);

function levelLabel(id) {
  return levelNames.has(id) ? levelNames.get(id) + '（' + id + '）' : id;
}

// Persist the exact CLI selection as one value so queued jobs and retries keep it.
export function modelPicker({ project = false, onChange } = {}) {
  const field = (name) => document.getElementById((project ? 'project-' : 'execution-') + name);
  const model = field('model');
  const level = field('variant');
  let catalog = { models: [] };
  let hasLevels = false;

  function describe(selection, names = catalog.names) {
    if (!selection) return '跟随 OpenCode 默认';
    const name = names?.[selection.split('#', 1)[0]];
    return name ? name + ' · ' + selection : selection;
  }

  function showSelection() {
    const id = model.value;
    const name = catalog.names?.[id];
    const slash = id.indexOf('/');
    model.dataset.named = String(Boolean(name));
    field('selection').hidden = !name;
    field('name').textContent = name || '';
    field('provider').textContent = name ? id.slice(0, slash) : '';
    field('id').textContent = name ? id.slice(slash) : '';
    model.title = name ? describe(id) : '';
  }

  function setDisabled(disabled) {
    model.disabled = disabled;
    level.disabled = disabled || !hasLevels;
  }

  function showLevels(saved = '') {
    const available = catalog.variants?.[model.value] ?? [];
    hasLevels = available.length > 0 || Boolean(saved);
    let label = '模型默认';
    if (model.value === inheritedModel) label = '继承全局等级';
    else if (!model.value) label = '请先选择执行模型';
    else if (!hasLevels) label = '模型默认（未提供其他等级）';
    const options = available.map((id) => new Option(levelLabel(id), id));
    if (saved && !available.includes(saved)) {
      options.push(new Option(levelLabel(saved) + ' · 已保存，未列出', saved));
    }
    level.replaceChildren(new Option(label, ''), ...options);
    level.value = saved;
    setDisabled(model.disabled);
  }

  function render(selection, choices = catalog) {
    catalog = choices;
    const [base, variant] = selection.split('#');
    const ids = new Set(catalog.models);
    if (base && base !== inheritedModel) ids.add(base);
    const options = [new Option('跟随 OpenCode 默认', '')];
    if (project) options.unshift(new Option('继承全局模型', inheritedModel));
    model.replaceChildren(...options, ...Array.from(ids, (id) => new Option(describe(id), id)));
    model.value = base;
    showSelection();
    showLevels(variant);
  }

  function value() {
    return level.value ? model.value + '#' + level.value : model.value;
  }

  model.addEventListener('change', () => {
    showSelection();
    showLevels();
    return onChange?.(value());
  });
  level.addEventListener('change', () => {
    showLevels(level.value);
    return onChange?.(value());
  });
  return { render, value, setDisabled, describe };
}
