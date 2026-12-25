import { t, isEnglish } from './i18n.mjs';
import { describeHarness as describeZh } from './engines.mjs';
import { dshModelPicker } from './dsh-model-view.mjs';

const levels = { off: 'Off', low: 'Low', high: 'High', max: 'Max' };
const zh = { off: '关闭', low: '低', high: '高', max: '最大' };
const inheritMarker = '@inherit';
const followHarness = () => t('跟随 Harness', 'Harness default');
const effortLabel = (value) => Object.hasOwn(levels, value)
  ? t(zh[value] + '（' + levels[value] + '）', levels[value]) : followHarness();
const teamLabel = value => value ? t('开启', 'On') : t('关闭', 'Off');

export function describeHarness(item) {
  if (!isEnglish()) return describeZh(item);
  const { dshModel, dshEffort, dshTeam } = item;
  return [dshModel || 'Harness default model', dshEffort && 'Reasoning ' + effortLabel(dshEffort),
    dshTeam != null && 'Team ' + teamLabel(dshTeam)].filter(Boolean).join(' · ');
}

// Each field is independently nullable. In particular, false explicitly disables teams.
export function dshSelection({ dshModel = null, dshEffort = null, dshTeam = null } = {}) {
  return { dshModel: dshModel ?? null, dshEffort: dshEffort ?? null, dshTeam: dshTeam ?? null };
}

export function sameDsh(a, b) {
  return a.dshModel === b.dshModel && a.dshEffort === b.dshEffort && a.dshTeam === b.dshTeam;
}

export function dshPicker(scope, onChange, request) {
  const byId = (id) => document.getElementById(scope + '-dsh-' + id);
  let nativeTeam = false;
  const model = dshModelPicker(scope, request, onChange, enabled => {
    nativeTeam = enabled;
    if (team == null && defaults?.dshTeam == null) {
      toggle.checked = enabled;
      if (scoped) onChange();
    }
  });
  const container = byId('note');
  const effort = byId('effort');
  const toggle = byId('team');
  const scoped = scope !== 'execution';
  const conversationScope = scope === 'conversation' || scope === 'session';
  const inheritLabel = () => conversationScope ? t('继承上级', 'Inherit') : t('继承全局', 'Inherit');
  const resetTeam = scoped ? byId('team-default') : null;
  let team, follow, followDefault, defaults;

  function relocalize() {
    model.relocalize();
    const previous = effort.value;
    follow = new Option(followHarness(), conversationScope ? inheritMarker : '');
    followDefault = conversationScope
      ? new Option(t('跟随 Harness 默认', 'Harness default'), 'default') : undefined;
    effort.replaceChildren(follow, ...(followDefault ? [followDefault] : []),
      ...Object.keys(levels).map((id) => new Option(effortLabel(id), id)));
    effort.value = conversationScope
      ? (previous === '' || previous === undefined || previous === null ? inheritMarker : previous)
      : (previous ?? '');
    if (defaults) inherit(defaults);
    else if (team !== undefined) selectTeam(team);
  }
  relocalize();

  function selectTeam(value) {
    team = value;
    toggle.checked = team ?? defaults?.dshTeam ?? nativeTeam;
    if (resetTeam) resetTeam.hidden = team == null;
  }

  effort.addEventListener('change', () => {
    if (effort.disabled) return;
    if (conversationScope) {
      return onChange({ dshEffort: effort.value === inheritMarker ? null : (effort.value || null) });
    }
    return onChange({ dshEffort: effort.value || null });
  });
  toggle.addEventListener('change', () => {
    if (toggle.disabled) return;
    selectTeam(toggle.checked);
    return onChange({ dshTeam: team });
  });
  resetTeam?.addEventListener('click', () => {
    if (resetTeam.disabled || team == null) return;
    selectTeam(null);
    return onChange({ dshTeam: null });
  });

  function render({ dshModel, dshEffort, dshTeam }) {
    model.render(dshModel);
    const encoded = conversationScope ? (dshEffort == null ? inheritMarker : dshEffort) : (dshEffort ?? '');
    if (effort.value !== encoded) effort.value = encoded;
    selectTeam(dshTeam);
  }

  function display(visible, busy) {
    container.hidden = !visible;
    effort.disabled = !visible || busy;
    model.setDisabled(effort.disabled);
    toggle.disabled = effort.disabled;
    if (resetTeam) resetTeam.disabled = effort.disabled;
  }

  function inherit(global) {
    defaults = global;
    model.inherit(global.dshModel);
    follow.textContent = inheritLabel() + ' · ' + effortLabel(global.dshEffort);
    if (followDefault) followDefault.textContent = t('跟随 Harness 默认', 'Harness default');
    selectTeam(team);
  }

  function describe(global) {
    const ownModel = model.value();
    const selected = conversationScope
      ? (ownModel === null ? global.dshModel : ownModel)
      : (ownModel || global.dshModel);
    let effortValue;
    if (conversationScope) {
      effortValue = effort.value === inheritMarker ? global.dshEffort : (effort.value || 'default');
    } else {
      effortValue = effort.value || global.dshEffort;
    }
    return (selected ? selected + ' · ' : '') + t('推理 ', 'Reasoning ') + effortLabel(effortValue) +
      t(' · 团队 ', ' · Team ') + teamLabel(team ?? global.dshTeam ?? nativeTeam);
  }

  const value = () => {
    const dshEffort = conversationScope
      ? (effort.value === inheritMarker ? null : (effort.value || null))
      : (effort.value || null);
    return { dshModel: model.value(), dshEffort, dshTeam: team };
  };
  function reset() {
    nativeTeam = false;
    model.reset();
  }
  return { display, render, value, inherit, describe, relocalize, load: model.load, reset };
}
