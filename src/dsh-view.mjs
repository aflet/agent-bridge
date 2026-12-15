const levels = { off: '关闭（Off）', low: '低（Low）', high: '高（High）', max: '最大（Max）' };
const effortLabel = (value) => levels[value] ?? '跟随 Harness';
const teamLabel = (value) => value == null ? '跟随 Harness' : value ? '开启' : '关闭';

// Both fields are independently nullable. In particular, false explicitly disables teams.
export function dshSelection({ dshEffort = null, dshTeam = null } = {}) {
  return { dshEffort, dshTeam };
}

export function sameDsh(a, b) {
  return a.dshEffort === b.dshEffort && a.dshTeam === b.dshTeam;
}

export function dshPicker(scope, onChange) {
  const byId = (id) => document.getElementById(scope + '-dsh-' + id);
  const container = byId('note');
  const effort = byId('effort');
  const follow = new Option('跟随 Harness', '');
  effort.replaceChildren(follow, ...Object.entries(levels).map(([value, label]) => new Option(label, value)));
  const buttons = [[byId('team-default'), null], [byId('team-on'), true], [byId('team-off'), false]];
  let team;

  function selectTeam(value) {
    team = value;
    for (const [button, selected] of buttons) button.setAttribute('aria-pressed', String(value === selected));
  }

  effort.addEventListener('change', () => {
    if (!effort.disabled) return onChange({ dshEffort: effort.value || null });
  });
  for (const [button, value] of buttons) {
    button.addEventListener('click', () => {
      if (button.disabled || value === team) return;
      selectTeam(value);
      return onChange({ dshTeam: value });
    });
  }

  function render({ dshEffort, dshTeam }) {
    if (effort.value !== (dshEffort ?? '')) effort.value = dshEffort ?? '';
    if (team !== dshTeam) selectTeam(dshTeam);
  }

  function display(visible, busy) {
    container.hidden = !visible;
    effort.disabled = !visible || busy;
    for (const [button] of buttons) button.disabled = effort.disabled;
  }

  function inherit(global) {
    follow.textContent = '继承全局 · ' + effortLabel(global.dshEffort);
    byId('team-default').textContent = global.dshTeam == null ? '继承全局' : '继承全局 · ' + teamLabel(global.dshTeam);
  }

  function describe(global) {
    return '推理 ' + effortLabel(effort.value || global.dshEffort) + ' · 团队 ' + teamLabel(team ?? global.dshTeam);
  }

  const value = () => ({ dshEffort: effort.value || null, dshTeam: team });
  return { display, render, value, inherit, describe };
}
