import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './jobs.mjs';
import { engineOptions, outputTokenKey, outputTokenKeys, teamSetting } from './engines.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const sessionFile = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/i;
const overrideKeys = ['engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort', ...outputTokenKeys];

function normalizeId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('会话编号无效。');
  return id.toLowerCase();
}

function titleFromPrompt(prompt) {
  if (typeof prompt !== 'string') return '';
  const line = prompt.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? '';
  return [...line].slice(0, 80).join('');
}

function isEmpty(overrides) {
  if (!overrides) return true;
  return !overrides.engine && !overrides.dshModel && overrides.dshEffort == null &&
    overrides.dshTeam == null && !overrides.claudeModel && overrides.claudeEffort == null &&
    outputTokenKeys.every((key) => overrides[key] == null) && overrides.model == null;
}

function firstNumber(...values) {
  for (const value of values) {
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

export function conversationStore(root, schema, resolveBase) {
  const folder = path.join(root, 'conversations');
  const sessionsFolder = path.join(root, 'sessions');
  const filename = (id) => path.join(folder, id + '.json');

  function readRecord(file) {
    try {
      if (!existsSync(file)) return undefined;
      const value = readJson(file);
      return value && typeof value === 'object' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  function readSession(id) {
    return readRecord(path.join(sessionsFolder, id + '.json')) ?? {};
  }

  function baseFor(workspace) {
    const candidates = [workspace, ''];
    let fallback = { workspace: '', global: {}, overrides: null };
    for (const candidate of candidates) {
      if (candidate === undefined) continue;
      try {
        const base = resolveBase(candidate);
        if (!base || typeof base !== 'object') continue;
        if (!('global' in base) && !('overrides' in base) && !('effective' in base)) {
          fallback = { workspace: candidate, global: base, overrides: null };
          if (candidate) return fallback;
          continue;
        }
        if (!('workspace' in base)) return base;
        if (base.workspace) return base;
        fallback = base;
      } catch {
        /* Try the next candidate, then global defaults. */
      }
    }
    return fallback;
  }

  function layered(key, overrides, project, global) {
    const own = overrides?.[key];
    if (own !== null && own !== undefined) return own;
    const local = project?.[key];
    if (local !== null && local !== undefined) return local;
    return global?.[key] ?? null;
  }

  function engineFor(overrides, project, global, requestedEngine) {
    if (requestedEngine) return requestedEngine;
    return layered('engine', overrides, project, global) ?? 'opencode';
  }

  function selectedOptions(engine, overrides, project, global) {
    const pick = (key) => {
      const own = overrides?.[key];
      if (own !== null && own !== undefined) return own;
      const local = project?.[key];
      if (local !== null && local !== undefined) return local;
      return undefined;
    };
    const settings = {};
    const dshModel = overrides?.dshModel || project?.dshModel;
    if (dshModel) settings.dshModel = dshModel;
    const dshEffort = pick('dshEffort');
    if (dshEffort !== undefined) settings.dshEffort = dshEffort;
    const dshTeam = pick('dshTeam');
    if (dshTeam !== undefined) settings.dshTeam = dshTeam;
    const claudeModel = overrides?.claudeModel || project?.claudeModel;
    if (claudeModel) settings.claudeModel = claudeModel;
    const claudeEffort = pick('claudeEffort');
    if (claudeEffort !== undefined) settings.claudeEffort = claudeEffort;
    // engineOptions resolves each field against the global defaults again.
    return engineOptions(engine, settings, global);
  }

  function inheritedSettings(global, project, baseEffective) {
    const rawTeam = layered('dshTeam', null, project, global);
    const verifier = baseEffective?.verifier ?? project?.verifier;
    return {
      enabled: Boolean(global.enabled) && project?.paused !== true,
      engine: layered('engine', null, project, global) ?? 'opencode',
      model: layered('model', null, project, global) ?? '',
      ...Object.fromEntries(outputTokenKeys.map((key) => [key, layered(key, null, project, global)])),
      dshModel: layered('dshModel', null, project, global) ?? null,
      dshEffort: layered('dshEffort', null, project, global) ?? null,
      dshTeam: rawTeam == null ? null : teamSetting(rawTeam),
      claudeModel: layered('claudeModel', null, project, global) ?? null,
      claudeEffort: layered('claudeEffort', null, project, global) ?? null,
      outputDirectory: baseEffective?.outputDirectory ?? project?.outputDirectory ?? global.outputDirectory ?? '',
      ...(verifier && { verifier }),
    };
  }

  function effectiveSettings(global, project, baseEffective, overrides, requestedEngine) {
    const engine = engineFor(overrides, project, global, requestedEngine);
    const maxOutputTokens = layered(outputTokenKey(engine), overrides, project, global);
    const model = engine === 'opencode' ? layered('model', overrides, project, global) ?? '' : '';
    const verifier = baseEffective?.verifier ?? project?.verifier;
    return {
      enabled: Boolean(global.enabled) && project?.paused !== true,
      engine,
      maxOutputTokens,
      model,
      ...selectedOptions(engine, overrides, project, global),
      outputDirectory: baseEffective?.outputDirectory ?? project?.outputDirectory ?? global.outputDirectory ?? '',
      ...(verifier && { verifier }),
    };
  }

  function normalizeOverrides(value) {
    const parsed = schema.parse(value ?? {});
    return { ...parsed, ...Object.fromEntries(overrideKeys.map((key) => [key, parsed?.[key] ?? null])) };
  }

  function get(conversationId, { workspace, engine: requestedEngine } = {}) {
    const id = normalizeId(conversationId);
    const file = filename(id);
    const stored = readRecord(file);
    const saved = stored !== undefined;
    const overrides = normalizeOverrides(stored?.overrides ?? {});
    const session = readSession(id);
    const base = baseFor(workspace || stored?.workspace || session.workspace);
    const global = base.global ?? {};
    const project = base.overrides ?? null;
    const baseEffective = base.effective ?? null;
    const resolvedWorkspace = base.workspace || stored?.workspace || session.workspace || '';
    const title = stored?.title || session.title || '';
    const updatedAt = firstNumber(stored?.updatedAt, session.updatedAt, stored && statMtime(file)) || null;
    return {
      conversationId: id,
      workspace: resolvedWorkspace,
      title,
      updatedAt,
      saved,
      inherited: inheritedSettings(global, project, baseEffective),
      overrides,
      effective: effectiveSettings(global, project, baseEffective, overrides, requestedEngine),
    };
  }

  function statMtime(file) {
    try { return statSync(file).mtimeMs; } catch { return 0; }
  }

  function save(conversationId, overrides, meta = {}) {
    const id = normalizeId(conversationId);
    const file = filename(id);
    const existing = readRecord(file);
    let parsed = null;
    if (overrides) {
      let merged = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
      if (existing) {
        // Older panels omit fields they don't know. Preserve those overrides.
        merged = { ...normalizeOverrides(existing.overrides ?? {}), ...merged };
      }
      parsed = normalizeOverrides(merged);
    }
    if (!parsed || isEmpty(parsed)) {
      rmSync(file, { force: true });
      const fallbackWorkspace = meta?.workspace ?? existing?.workspace;
      return get(id, { workspace: fallbackWorkspace });
    }
    mkdirSync(folder, { recursive: true });
    const updatedAt = Number.isFinite(meta?.updatedAt) ? meta.updatedAt : Date.now();
    const record = {
      ...existing,
      ...meta,
      conversationId: id,
      workspace: meta?.workspace ?? existing?.workspace ?? '',
      title: meta?.title ?? existing?.title ?? '',
      updatedAt,
      overrides: parsed,
    };
    writeJson(file, record);
    return get(id, { workspace: meta?.workspace ?? existing?.workspace });
  }

  function list(recentJobs = []) {
    const entries = new Map();
    const ensure = (value) => {
      if (typeof value !== 'string' || !uuid.test(value)) return null;
      const id = value.toLowerCase();
      if (!entries.has(id)) {
        entries.set(id, { conversationId: id, workspace: '', title: '', updatedAt: 0, saved: false });
      }
      return entries.get(id);
    };
    const merge = (id, { workspace, title, updatedAt, saved } = {}) => {
      const entry = ensure(id);
      if (!entry) return;
      if (saved) entry.saved = true;
      if (typeof workspace === 'string' && workspace) entry.workspace = entry.workspace || workspace;
      if (typeof title === 'string' && title && !entry.title) entry.title = title;
      if (Number.isFinite(updatedAt)) entry.updatedAt = Math.max(entry.updatedAt, updatedAt);
    };

    for (const [directory, isConversation] of [[sessionsFolder, false], [folder, true]]) {
      if (!existsSync(directory)) continue;
      for (const name of readdirSync(directory)) {
        if (!sessionFile.test(name)) continue;
        const file = path.join(directory, name);
        const record = readRecord(file);
        if (!record) continue;
        const id = typeof record.conversationId === 'string' && uuid.test(record.conversationId)
          ? record.conversationId : name.slice(0, -5);
        merge(id, {
          workspace: record.workspace,
          title: record.title,
          updatedAt: firstNumber(record.updatedAt, statMtime(file)),
          saved: isConversation,
        });
      }
    }

    const jobs = Array.isArray(recentJobs) ? recentJobs : recentJobs?.items ?? [];
    for (const job of jobs) {
      const updatedAt = firstNumber(job?.updatedAt, job?.finishedAt, job?.createdAt);
      const title = typeof job?.title === 'string' && job.title
        ? job.title : titleFromPrompt(job?.plan);
      merge(job?.conversationId, { workspace: job?.workspace, title, updatedAt });
    }

    return [...entries.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.conversationId.localeCompare(b.conversationId));
  }

  return { get, save, list };
}
