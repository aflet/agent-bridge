import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './jobs.mjs';
import { claudeEfforts, engineIds, isClaudeModel } from './engines.mjs';
import { isDshModel } from './dsh-models.mjs';
import { checkPresetAvailability, presetToConversationOverrides, presetToGlobalChanges } from './preset-utils.mjs';

export const maxPresets = 5;
export { checkPresetAvailability, presetToConversationOverrides, presetToGlobalChanges };

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const opencodeModel = /^[\p{L}\p{M}\p{N}._+@:-]+\/[\p{L}\p{M}\p{N}._+@:/-]+(?:#[\p{L}\p{M}\p{N}._+@:-]+)?$/u;
const dshEfforts = ['default', 'off', 'low', 'high', 'max'];
const claudeEffortIds = ['default', ...claudeEfforts];

function parseEngine(value, schemas) {
  if (schemas?.engine && typeof schemas.engine.safeParse === 'function') {
    const result = schemas.engine.safeParse(value);
    if (!result.success) throw new Error('预设执行引擎无效。');
    return result.data;
  }
  if (!engineIds.includes(value)) throw new Error('预设执行引擎无效。');
  return value;
}

function parseModel(value, schema, fallbackCheck, message) {
  const model = value === null || value === undefined ? '' : value;
  if (typeof model !== 'string') throw new Error(message);
  if (schema && typeof schema.safeParse === 'function') {
    const result = schema.safeParse(model);
    if (!result.success) throw new Error(message);
    return result.data ?? '';
  }
  if (model !== '' && !fallbackCheck(model)) throw new Error(message);
  return model;
}

function normalizeName(value, required = true) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string') throw new Error('预设名称不能为空。');
  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (!length) throw new Error('预设名称不能为空。');
  if (length > 40) throw new Error('预设名称最多 40 个字。');
  return trimmed;
}

function normalizeTokens(value, existing) {
  if (value === undefined) return existing ?? null;
  if (value === null || value === '') return null;
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('预设最大输出 Token 须为正整数或留空。');
  return number;
}

function buildPreset(input, existing, schemas) {
  const engine = parseEngine(input.engine !== undefined ? input.engine : existing?.engine, schemas);
  const name = normalizeName(input.name !== undefined ? input.name : existing?.name, existing === undefined);
  const preset = {
    id: existing?.id ?? randomUUID(),
    name,
    engine,
    maxOutputTokens: normalizeTokens(input.maxOutputTokens, existing?.maxOutputTokens),
    updatedAt: Date.now(),
  };
  if (engine === 'opencode') {
    preset.model = parseModel(
      input.model !== undefined ? input.model : existing?.engine === 'opencode' ? existing.model : '',
      schemas?.model,
      (value) => value.length <= 512 && opencodeModel.test(value),
      '无效的 OpenCode 模型标识。',
    );
  } else if (engine === 'dsh') {
    preset.dshModel = parseModel(
      input.dshModel !== undefined ? input.dshModel : existing?.engine === 'dsh' ? existing.dshModel : '',
      schemas?.dshModel,
      isDshModel,
      '无效的 Harness 模型标识。',
    );
    const effort = input.dshEffort !== undefined ? input.dshEffort
      : existing?.engine === 'dsh' ? existing.dshEffort : 'default';
    const dshEffort = effort === null || effort === undefined || effort === '' ? 'default' : effort;
    if (!dshEfforts.includes(dshEffort)) throw new Error('无效的 Harness 推理等级。');
    preset.dshEffort = dshEffort;
    const team = input.dshTeam !== undefined ? input.dshTeam
      : existing?.engine === 'dsh' ? existing.dshTeam : null;
    if (team !== null && team !== undefined && typeof team !== 'boolean') throw new Error('无效的 Harness 团队设置。');
    preset.dshTeam = typeof team === 'boolean' ? team : null;
  } else {
    preset.claudeModel = parseModel(
      input.claudeModel !== undefined ? input.claudeModel : existing?.engine === 'claude' ? existing.claudeModel : '',
      schemas?.claudeModel,
      isClaudeModel,
      'Claude Code 模型标识无效。',
    );
    const effort = input.claudeEffort !== undefined ? input.claudeEffort
      : existing?.engine === 'claude' ? existing.claudeEffort : 'default';
    const claudeEffort = effort === null || effort === undefined || effort === '' ? 'default' : effort;
    if (!claudeEffortIds.includes(claudeEffort)) throw new Error('无效的 Claude 推理等级。');
    preset.claudeEffort = claudeEffort;
  }
  return preset;
}

function sanitizeStored(raw, schemas) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const preset = buildPreset(raw, undefined, schemas);
    if (typeof raw.id !== 'string' || !uuid.test(raw.id)) return null;
    preset.id = raw.id.toLowerCase();
    if (Number.isFinite(raw.updatedAt)) preset.updatedAt = raw.updatedAt;
    return preset;
  } catch {
    return null;
  }
}

export function presetStore(dataRoot, schemas = {}) {
  const file = path.join(dataRoot, 'presets.json');

  function read() {
    try {
      if (!existsSync(file)) return [];
      const data = readJson(file);
      const list = Array.isArray(data) ? data : Array.isArray(data?.presets) ? data.presets : null;
      if (!list) return [];
      return list.map((entry) => sanitizeStored(entry, schemas)).filter(Boolean).slice(0, maxPresets);
    } catch {
      return [];
    }
  }

  function write(list) {
    mkdirSync(dataRoot, { recursive: true });
    writeJson(file, { presets: list });
  }

  function list() {
    return read().map((preset) => ({ ...preset }));
  }

  function get(id) {
    if (typeof id !== 'string') return undefined;
    const key = id.toLowerCase();
    const preset = read().find((entry) => entry.id.toLowerCase() === key);
    return preset ? { ...preset } : undefined;
  }

  function findByName(name) {
    if (typeof name !== 'string') return undefined;
    const key = name.trim().toLowerCase();
    if (!key) return undefined;
    const preset = read().find((entry) => entry.name.trim().toLowerCase() === key);
    return preset ? { ...preset } : undefined;
  }

  function ensureUniqueName(name, list, exceptId) {
    const key = name.trim().toLowerCase();
    if (list.some((entry) => entry.id !== exceptId && entry.name.trim().toLowerCase() === key)) {
      throw new Error('已存在同名预设。');
    }
  }

  function create(input = {}) {
    const current = read();
    if (current.length >= maxPresets) throw new Error('最多保存 5 套命名预设。');
    const preset = buildPreset(input, undefined, schemas);
    ensureUniqueName(preset.name, current);
    current.push(preset);
    write(current);
    return { ...preset };
  }

  function update(id, patch = {}) {
    if (typeof id !== 'string') throw new Error('找不到指定预设。');
    const key = id.toLowerCase();
    const current = read();
    const index = current.findIndex((entry) => entry.id.toLowerCase() === key);
    if (index < 0) throw new Error('找不到指定预设。');
    const existing = current[index];
    const preset = buildPreset(patch, existing, schemas);
    ensureUniqueName(preset.name, current, existing.id);
    current[index] = preset;
    write(current);
    return { ...preset };
  }

  function remove(id) {
    if (typeof id !== 'string') return false;
    const key = id.toLowerCase();
    const current = read();
    const next = current.filter((entry) => entry.id.toLowerCase() !== key);
    if (next.length === current.length) return false;
    write(next);
    return true;
  }

  return { list, get, findByName, create, update, remove };
}
