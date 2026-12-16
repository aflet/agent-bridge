export const defaultOutputTokens = 128000;
export const outputTokenKey = engine => engine === 'dsh' ? 'dshMaxOutputTokens' : 'opencodeMaxOutputTokens';

// Older task records predate the engine selector and always ran with OpenCode.
export function engineName(engine) {
  return engine === 'dsh' ? 'DeepSeek Harness' : 'OpenCode';
}

// v4.6.0 saved this value in settings and job snapshots. Treat it as permission
// to collaborate, including on retries, without rewriting existing records.
export const teamSetting = value => value === 'required' ? true : value;

// A blank model also means inherit. Explicit false overrides a global team opt-in.
export function harnessOptions(settings, defaults = {}) {
  const dshModel = settings.dshModel || defaults.dshModel;
  const dshEffort = settings.dshEffort ?? defaults.dshEffort;
  const dshTeam = teamSetting(settings.dshTeam ?? defaults.dshTeam);
  return {
    ...(dshModel && { dshModel }),
    ...(dshEffort != null && { dshEffort }),
    ...(dshTeam != null && { dshTeam }),
  };
}

export function describeHarness({ dshModel, dshEffort, dshTeam }) {
  const effort = { off: 'Off', low: 'Low', high: 'High', max: 'Max' }[dshEffort];
  return [dshModel || 'Harness 默认模型', effort && '推理 ' + effort,
    dshTeam != null && (dshTeam ? '团队开启' : '团队关闭')].filter(Boolean).join(' · ');
}
