import { outputTokenKey } from './engines.mjs';

function unavailableModel(model) {
  return {
    available: false,
    missingModel: model,
    warning: '预设引用的模型 ' + model + ' 不在本机模型列表中。',
    warningEn: 'The preset model ' + model + ' is not in the local model list.',
  };
}

function unavailableEffort(model, effort) {
  return {
    available: false,
    missingModel: model,
    missingEffort: effort,
    warning: '预设引用的模型 ' + model + ' 未列出推理等级 ' + effort + '。',
    warningEn: 'The preset model ' + model + ' does not list the effort level ' + effort + '.',
  };
}

// Expand a named preset into conversation overrides. Fields that follow the
// engine default are kept explicit so a saved preset is not overridden by
// project or global settings.
export function presetToConversationOverrides(preset = {}) {
  const engine = preset.engine;
  const overrides = { engine };
  if (engine === 'opencode') {
    overrides.model = typeof preset.model === 'string' ? preset.model : '';
  } else if (engine === 'dsh') {
    overrides.dshModel = typeof preset.dshModel === 'string' ? preset.dshModel : '';
    overrides.dshEffort = preset.dshEffort || 'default';
    overrides.dshTeam = typeof preset.dshTeam === 'boolean' ? preset.dshTeam : null;
  } else if (engine === 'claude') {
    overrides.claudeModel = typeof preset.claudeModel === 'string' ? preset.claudeModel : '';
    overrides.claudeEffort = preset.claudeEffort || 'default';
  }
  if (engine) {
    overrides[outputTokenKey(engine)] = Number.isSafeInteger(preset.maxOutputTokens) && preset.maxOutputTokens > 0
      ? preset.maxOutputTokens : null;
  }
  return overrides;
}

// Expand a named preset into global settings changes accepted by opencode_switch.
export function presetToGlobalChanges(preset = {}) {
  const engine = preset.engine;
  const changes = { engine };
  if (engine === 'opencode') {
    changes.model = typeof preset.model === 'string' ? preset.model : '';
  } else if (engine === 'dsh') {
    changes.dshModel = typeof preset.dshModel === 'string' ? preset.dshModel : '';
    changes.dshEffort = preset.dshEffort && preset.dshEffort !== 'default' ? preset.dshEffort : null;
    changes.dshTeam = typeof preset.dshTeam === 'boolean' ? preset.dshTeam : null;
  } else if (engine === 'claude') {
    changes.claudeModel = preset.claudeModel || null;
    changes.claudeEffort = preset.claudeEffort && preset.claudeEffort !== 'default' ? preset.claudeEffort : null;
  }
  if (Number.isSafeInteger(preset.maxOutputTokens) && preset.maxOutputTokens > 0) {
    changes[outputTokenKey(engine)] = preset.maxOutputTokens;
  }
  return changes;
}

// Sticky fallback check: only a non-empty local catalog can invalidate a preset.
// An empty or unavailable catalog leaves the preset untouched for the user to
// retry after refreshing.
export function checkPresetAvailability(preset = {}, catalog) {
  const models = Array.isArray(catalog?.models) ? catalog.models.filter((item) => typeof item === 'string') : [];
  if (!models.length) return { available: true };
  const engine = preset.engine;
  if (engine === 'opencode') {
    const selection = typeof preset.model === 'string' ? preset.model.trim() : '';
    if (!selection) return { available: true };
    const [base, variant] = selection.split('#');
    if (!models.includes(base)) return unavailableModel(selection);
    if (variant) {
      const variants = catalog?.variants && typeof catalog.variants === 'object' ? catalog.variants[base] : undefined;
      if (Array.isArray(variants) && !variants.includes(variant)) return unavailableEffort(selection, variant);
    }
    return { available: true };
  }
  if (engine === 'dsh') {
    const model = typeof preset.dshModel === 'string' ? preset.dshModel.trim() : '';
    if (!model) return { available: true };
    if (!models.includes(model)) return unavailableModel(model);
    const effort = preset.dshEffort && preset.dshEffort !== 'default' ? preset.dshEffort : '';
    if (effort && Array.isArray(catalog?.efforts) && !catalog.efforts.includes(effort)) {
      return unavailableEffort(model, effort);
    }
    return { available: true };
  }
  if (engine === 'claude') {
    const model = typeof preset.claudeModel === 'string' ? preset.claudeModel.trim() : '';
    if (!model) return { available: true };
    if (!models.includes(model)) return unavailableModel(model);
    const effort = preset.claudeEffort && preset.claudeEffort !== 'default' ? preset.claudeEffort : '';
    if (effort && Array.isArray(catalog?.efforts) && !catalog.efforts.includes(effort)) {
      return unavailableEffort(model, effort);
    }
    return { available: true };
  }
  return { available: true };
}
