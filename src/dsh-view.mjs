import { t, isEnglish } from './i18n.mjs';
import { describeHarness as describeZh } from './engines.mjs';
import { dshModelPicker } from './dsh-model-view.mjs';

const levels = { off: 'Off', low: 'Low', high: 'High', max: 'Max' };
const zh = { off: '关闭', low: '低', high: '高', max: '最大' };
const followHarness = () => t('跟随 Harness', 'Harness default');
const effortLabel = (value) => Object.hasOwn(levels, value)
  ? t(zh[value] + '（' + levels[value] + '）', levels[value]) : followHarness();
const teamLabel = (value) => value == null ? followHarness() : value === 'required' ? t('强制', 'Required')
  : value ? t('自动', 'Auto') : t('关闭', 'Off');

export function describeHarness(item) {
  if (!isEnglish()) return describeZh(item);
  const { dshModel, dshEffort, dshTeam } = item;
  return [dshModel || 'Harness default model', dshEffort && 'Reasoning ' + effortLabel(dshEffort),
    dshTeam != null && 'Team ' + teamLabel(dshTeam)].filter(Boolean).join(' · ');
}

// Each field is independently nullable. In particular, false explicitly disables teams.
export function dshSelection({ dshModel = null, dshEffort = null, dshTeam = null } = {}) {
  return { dshModel: dshModel || null, dshEffort, dshTeam };
}

export function sameDsh(a, b) {
  return a.dshModel === b.dshModel && a.dshEffort === b.dshEffort && a.dshTeam === b.dshTeam;
}

export function dshPicker(scope, onChange, request) {
  const byId = (id) => document.getElementById(scope + '-dsh-' + id);
  const model = dshModelPicker(scope, request, onChange);
  const container = byId('note');
  const effort = byId('effort');
  const buttons = [[byId('team-default'), null], [byId('team-on'), true],
    [byId('team-required'), 'required'], [byId('team-off'), false]];
  let team, follow, defaults;

  function relocalize() {
    model.relocalize();
    const value = effort.value ?? '';
    follow = new Option(followHarness(), '');
    effort.replaceChildren(follow, ...Object.keys(levels).map((id) => new Option(effortLabel(id), id)));
    effort.value = value;
    for (const [button, selected] of buttons) button.textContent = teamLabel(selected);
    if (defaults) inherit(defaults);
  }
  relocalize();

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

  function render({ dshModel, dshEffort, dshTeam }) {
    model.render(dshModel);
    if (effort.value !== (dshEffort ?? '')) effort.value = dshEffort ?? '';
    if (team !== dshTeam) selectTeam(dshTeam);
  }

  function display(visible, busy) {
    container.hidden = !visible;
    effort.disabled = !visible || busy;
    model.setDisabled(effort.disabled);
    for (const [button] of buttons) button.disabled = effort.disabled;
  }

  function inherit(global) {
    defaults = global;
    model.inherit(global.dshModel);
    const label = t('继承全局', 'Inherit');
    follow.textContent = label + ' · ' + effortLabel(global.dshEffort);
    byId('team-default').textContent = global.dshTeam == null ? label : label + ' · ' + teamLabel(global.dshTeam);
  }

  function describe(global) {
    const selected = model.value() || global.dshModel;
    return (selected ? selected + ' · ' : '') + t('推理 ', 'Reasoning ') + effortLabel(effort.value || global.dshEffort) +
      t(' · 团队 ', ' · Team ') + teamLabel(team ?? global.dshTeam);
  }

  const value = () => ({ dshModel: model.value(), dshEffort: effort.value || null, dshTeam: team });
  return { display, render, value, inherit, describe, relocalize, load: model.load, reset: model.reset };
}
