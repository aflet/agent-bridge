import { engineName } from './engines.mjs';
import { t } from './i18n.mjs';

const byId = id => document.getElementById(id);

// Project diagnostics and conversation links can change tabs without a click.
export function showSettingsScope(active) {
  for (const key of ['global', 'project', 'conversation', 'permissions']) {
    byId('scope-' + key).setAttribute('aria-pressed', String(active === key));
    byId(key + '-settings').hidden = active !== key;
  }
}

export function permissionRules({ request, feedback, node, badge, date }) {
  const project = byId('permissions-project');
  const type = byId('permissions-type');
  const refresh = byId('permissions-refresh');
  const list = byId('permissions-list');
  const note = byId('permissions-feedback');
  let panel, confirming, error;
  let rules = [];
  let busy = false;
  let generation = 0;

  function row(rule) {
    const denied = rule.effect === 'deny';
    const item = node('div', 'permission-rule');
    const header = node('div', 'rule-heading');
    const kind = rule.kind === 'execute' ? t('命令', 'Command') + ' · ' + engineName(rule.engine)
      : rule.kind === 'directory' ? t('读取目录', 'Read folder') : t('读取文件', 'Read file');
    header.append(badge(denied ? t('已阻止', 'Blocked') : t('已允许', 'Allowed'), denied ? 'error' : 'ok'),
      node('strong', '', kind));
    const target = node('code', 'rule-target', rule.value);
    const footer = node('div', 'rule-footer');
    footer.append(node('span', 'muted', date(rule.createdAt)));
    const actions = node('div', 'rule-actions');
    const button = (label, click, css = '') => {
      const action = node('button', 'utility' + css, label);
      action.type = 'button';
      action.disabled = busy;
      action.setAttribute('aria-describedby', target.id);
      action.addEventListener('click', click);
      actions.append(action);
      return action;
    };
    target.id = 'permission-target-' + rule.id;
    const armed = confirming === rule.id;
    if (armed) button(t('取消', 'Cancel'), () => selectRule());
    const revoke = button(armed ? t('确认撤销', 'Confirm revoke') : t('撤销', 'Revoke'),
      () => armed ? load(rule.id) : selectRule(rule.id), armed ? ' danger' : '');
    footer.append(actions);
    item.append(header, target, node('p', 'muted rule-project', rule.workspace), footer);
    return { item, revoke };
  }

  function render(focusId) {
    const projects = [...new Set(rules.map(rule => rule.workspace))].sort();
    const selected = projects.includes(project.value) ? project.value : '';
    project.replaceChildren(new Option(t('全部项目', 'All projects'), ''),
      ...projects.map(path => new Option(path, path)));
    project.value = selected;
    project.title = selected;
    project.disabled = type.disabled = refresh.disabled = busy;
    const filtered = rules.filter(rule => (!selected || rule.workspace === selected) &&
      (!type.value || (rule.effect === 'deny' ? 'deny' : rule.kind) === type.value));
    byId('permissions-count').textContent = t('项目授权规则', 'Project rules') + ' · ' + filtered.length;
    const rows = filtered.map(row);
    list.replaceChildren(...rows.map(entry => entry.item));
    if (focusId) rows[filtered.findIndex(rule => rule.id === focusId)]?.revoke.focus();
    if (busy) feedback(note, confirming ? t('正在撤销…', 'Revoking…') : t('正在读取授权规则…', 'Loading rules…'));
    else if (error) feedback(note, error, 'error');
    else if (!rules.length) feedback(note, t('暂无规则。在权限请求中保存的项目规则会显示在这里。',
      'No rules yet. Rules saved from permission requests will appear here.'));
    else feedback(note, filtered.length ? '' : t('没有符合筛选条件的规则。', 'No matching rules.'));
  }

  function selectRule(id) {
    const focus = id || confirming;
    confirming = id;
    render(focus);
  }

  async function load(id) {
    if (!panel || busy || (id && confirming !== id)) return;
    const current = generation;
    confirming = id;
    busy = true;
    error = '';
    render();
    try {
      const result = await request('opencode_permission_rules', { panel, action: id ? 'revoke' : 'list', ...(id && { id }) });
      if (current === generation) rules = result.rules;
    } catch (cause) {
      if (current === generation) error = (id ? t('撤销失败。', 'Could not revoke the rule. ')
        : t('读取授权规则失败。', 'Could not load rules. ')) + cause.message;
    } finally {
      if (current === generation) {
        busy = false;
        confirming = undefined;
        render();
      }
    }
  }

  byId('scope-permissions').addEventListener('click', () => {
    showSettingsScope('permissions');
    return load();
  });
  refresh.addEventListener('click', () => load());
  for (const select of [project, type]) select.addEventListener('change', () => {
    confirming = undefined;
    render();
  });
  return {
    reset(id) {
      ++generation;
      panel = id;
      rules = [];
      busy = false;
      confirming = error = undefined;
      project.value = type.value = '';
      render();
    },
    relocalize: () => render(),
  };
}
