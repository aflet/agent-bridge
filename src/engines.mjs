const names = { opencode: 'OpenCode', dsh: 'DeepSeek Harness', claude: 'Claude Code' };
export const engineIds = Object.keys(names);
export const defaultOutputTokens = 128000;
export const outputTokenKey = engine => engine + 'MaxOutputTokens';
export const outputTokenKeys = engineIds.map(outputTokenKey);

// Older task records predate the engine selector and always ran with OpenCode.
export function engineName(engine) {
  return Object.hasOwn(names, engine) ? names[engine] : names.opencode;
}

// Claude accepts aliases and complete model IDs, including the [1m] suffix.
export const isClaudeModel = value => typeof value === 'string' && value.length <= 256 &&
  /^[a-z0-9][a-z0-9._+@:/-]*(?:\[1m\])?$/i.test(value);
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

const isSet = value => value !== null && value !== undefined;

export function engineOptions(engine, settings, defaults = {}) {
  if (engine === 'dsh') return harnessOptions(settings, defaults);
  if (engine !== 'claude') return {};
  const claudeModel = isSet(settings.claudeModel) ? settings.claudeModel : defaults.claudeModel;
  const claudeEffort = isSet(settings.claudeEffort) ? settings.claudeEffort : defaults.claudeEffort;
  return {
    ...(isSet(claudeModel) && claudeModel !== '' && { claudeModel }),
    ...(isSet(claudeEffort) && claudeEffort !== '' && claudeEffort !== 'default' && { claudeEffort }),
  };
}

// v4.6.0 saved this value in settings and job snapshots. Treat it as permission
// to collaborate, including on retries, without rewriting existing records.
export const teamSetting = value => value === 'required' ? true : value;

// null/undefined means inherit the upper layer; "" explicitly follows the
// engine default and "default" explicitly resets the reasoning effort.
export function harnessOptions(settings, defaults = {}) {
  const dshModel = isSet(settings.dshModel) ? settings.dshModel : defaults.dshModel;
  const dshEffort = isSet(settings.dshEffort) ? settings.dshEffort : defaults.dshEffort;
  const dshTeam = teamSetting(isSet(settings.dshTeam) ? settings.dshTeam : defaults.dshTeam);
  return {
    ...(isSet(dshModel) && dshModel !== '' && { dshModel }),
    ...(isSet(dshEffort) && dshEffort !== '' && dshEffort !== 'default' && { dshEffort }),
    ...(isSet(dshTeam) && { dshTeam }),
  };
}

export function describeHarness({ dshModel, dshEffort, dshTeam }) {
  const effort = { off: 'Off', low: 'Low', high: 'High', max: 'Max' }[dshEffort];
  return [dshModel || 'Harness 默认模型', effort && '推理 ' + effort,
    dshTeam != null && (dshTeam ? '团队开启' : '团队关闭')].filter(Boolean).join(' · ');
}
