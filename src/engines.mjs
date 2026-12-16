export const defaultOutputTokens = 128000;
export const outputTokenKey = engine => engine === 'dsh' ? 'dshMaxOutputTokens' : 'opencodeMaxOutputTokens';

// Older task records predate the engine selector and always ran with OpenCode.
export function engineName(engine) {
  return engine === 'dsh' ? 'DeepSeek Harness' : 'OpenCode';
}

// A blank model also means inherit. Explicit false overrides a global team opt-in.
export function harnessOptions(settings, defaults = {}) {
  const dshModel = settings.dshModel || defaults.dshModel;
  const dshEffort = settings.dshEffort ?? defaults.dshEffort;
  const dshTeam = settings.dshTeam ?? defaults.dshTeam;
  return {
    ...(dshModel && { dshModel }),
    ...(dshEffort != null && { dshEffort }),
    ...(dshTeam != null && { dshTeam }),
  };
}

export function describeHarness({ dshModel, dshEffort, dshTeam }) {
  const effort = { off: 'Off', low: 'Low', high: 'High', max: 'Max' }[dshEffort];
  return [dshModel || 'Harness 默认模型', effort && '推理 ' + effort,
    dshTeam != null && (dshTeam === 'required' ? '团队强制' : dshTeam ? '团队自动' : '团队关闭')].filter(Boolean).join(' · ');
}
