// Older task records predate the engine selector and always ran with OpenCode.
export function engineName(engine) {
  return engine === 'dsh' ? 'DeepSeek Harness' : 'OpenCode';
}

// null means inherit. An explicit false must override a global team opt-in.
export function harnessOptions(settings, defaults = {}) {
  const dshEffort = settings.dshEffort ?? defaults.dshEffort;
  const dshTeam = settings.dshTeam ?? defaults.dshTeam;
  return {
    ...(dshEffort != null && { dshEffort }),
    ...(dshTeam != null && { dshTeam }),
  };
}

export function describeHarness({ dshEffort, dshTeam }) {
  const effort = { off: 'Off', low: 'Low', high: 'High', max: 'Max' }[dshEffort];
  return ['Harness 默认模型', effort && '推理 ' + effort,
    dshTeam != null && (dshTeam ? '团队开启' : '团队关闭')].filter(Boolean).join(' · ');
}
