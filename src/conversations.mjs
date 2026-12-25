import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './jobs.mjs';
import { engineOptions, outputTokenKey, outputTokenKeys, teamSetting } from './engines.mjs';
import { readSessionSnapshot } from './session-snapshot.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const sessionFile = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/i;
const overrideKeys = [
  'engine', 'model', 'dshModel', 'dshEffort', 'dshTeam', 'claudeModel', 'claudeEffort',
  'paused', 'outputDirectory', ...outputTokenKeys,
];
const sharedKeys = new Set(['engine', 'paused', 'outputDirectory']);
const engineKeys = {
  opencode: new Set(['model', outputTokenKey('opencode')]),
  dsh: new Set(['dshModel', 'dshEffort', 'dshTeam', outputTokenKey('dsh')]),
  claude: new Set(['claudeModel', 'claudeEffort', outputTokenKey('claude')]),
};

function normalizeId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('会话编号无效。');
  return id.toLowerCase();
}

function normalizeAlias(value) {
  if (typeof value !== 'string') return '';
  return [...value.trim()].slice(0, 80).join('');
}

function titleFromPrompt(prompt) {
  if (typeof prompt !== 'string') return '';
  const line = prompt.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? '';
  return [...line].slice(0, 80).join('');
}

function isEmpty(overrides) {
  if (!overrides) return true;
  if (overrides.paused === true) return false;
  return overrideKeys.every((key) => key === 'paused' || overrides[key] === null || overrides[key] === undefined);
}

function hiddenOverrideKeys(engine, overrides) {
  if (!overrides) return [];
  const visible = engineKeys[engine] ?? engineKeys.opencode;
  return overrideKeys.filter((key) => !sharedKeys.has(key) && !visible.has(key) &&
    overrides[key] !== null && overrides[key] !== undefined);
}

function summarizeOverrides(overrides, engine) {
  const pick = (key) => overrides[key] !== null && overrides[key] !== undefined ? overrides[key] : null;
  const modelKey = engine === 'dsh' ? 'dshModel' : engine === 'claude' ? 'claudeModel' : 'model';
  return {
    engine: pick('engine'),
    model: pick(modelKey),
    paused: overrides.paused === true,
    outputDirectory: pick('outputDirectory'),
  };
}

function firstNumber(...values) {
  for (const value of values) {
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function maxNumber(...values) {
  return values.reduce((max, value) => Number.isFinite(value) ? Math.max(max, value) : max, 0);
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

  function readSnapshot() {
    return readSessionSnapshot(root).sessions;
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
    const ownDshModel = overrides?.dshModel;
    // Legacy project records only mean an override when non-empty; model "",
    // dshEffort "default" and claudeModel "" explicitly reset engine defaults.
    const dshModel = ownDshModel !== null && ownDshModel !== undefined
      ? ownDshModel : (project?.dshModel || undefined);
    if (dshModel !== undefined) settings.dshModel = dshModel;
    const dshEffort = pick('dshEffort');
    if (dshEffort !== undefined) settings.dshEffort = dshEffort;
    const dshTeam = pick('dshTeam');
    if (dshTeam !== undefined) settings.dshTeam = dshTeam;
    const ownClaudeModel = overrides?.claudeModel;
    const claudeModel = ownClaudeModel !== null && ownClaudeModel !== undefined
      ? ownClaudeModel : (project?.claudeModel || undefined);
    if (claudeModel !== undefined) settings.claudeModel = claudeModel;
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
    const ownOutput = overrides?.outputDirectory;
    const outputDirectory = ownOutput !== null && ownOutput !== undefined
      ? ownOutput
      : (baseEffective?.outputDirectory ?? project?.outputDirectory ?? global.outputDirectory ?? '');
    return {
      enabled: Boolean(global.enabled) && project?.paused !== true && overrides?.paused !== true,
      engine,
      maxOutputTokens,
      model,
      ...selectedOptions(engine, overrides, project, global),
      outputDirectory,
      ...(verifier && { verifier }),
    };
  }

  function normalizeOverrides(value) {
    const parsed = schema.parse(value ?? {});
    const normalized = Object.fromEntries(overrideKeys.map((key) => [key, parsed?.[key] ?? null]));
    normalized.paused = normalized.paused === true ? true : null;
    return normalized;
  }

  function statMtime(file) {
    try { return statSync(file).mtimeMs; } catch { return 0; }
  }

  function snapshotFields(snapshot) {
    return {
      archived: snapshot?.archived === true,
      pinned: snapshot?.pinned === true,
      runState: snapshot?.runState ?? '',
      updateTime: snapshot?.updateTime ?? null,
    };
  }

  function baseSource(base) {
    if (base?.configSource === 'project' || base?.configSource === 'global') return base.configSource;
    const overrides = base?.overrides;
    if (overrides && typeof overrides === 'object' && Object.entries(overrides).some(([key, value]) =>
      value !== null && value !== undefined && !(key === 'paused' && value === false))) return 'project';
    return 'global';
  }

  function get(conversationId, { workspace, engine: requestedEngine } = {}) {
    const id = normalizeId(conversationId);
    const file = filename(id);
    const stored = readRecord(file);
    const overrides = normalizeOverrides(stored?.overrides ?? {});
    const saved = stored !== undefined && !isEmpty(overrides);
    const alias = normalizeAlias(stored?.alias ?? '');
    const session = readSession(id);
    const snapshot = readSnapshot()[id];
    const base = baseFor(workspace || stored?.workspace || session.workspace);
    const global = base.global ?? {};
    const project = base.overrides ?? null;
    const baseEffective = base.effective ?? null;
    const resolvedWorkspace = base.workspace || stored?.workspace || session.workspace || '';
    const title = snapshot?.title || stored?.title || session.title || '';
    const updatedAt = maxNumber(stored?.updatedAt, snapshot?.updatedAt, session.updatedAt,
      stored && statMtime(file)) || firstNumber(stored?.updatedAt, snapshot?.updatedAt, session.updatedAt, stored && statMtime(file)) || null;
    const effective = effectiveSettings(global, project, baseEffective, overrides, requestedEngine);
    const configSource = saved ? 'conversation' : baseSource(base);
    return {
      conversationId: id,
      workspace: resolvedWorkspace,
      title,
      updatedAt,
      saved,
      alias,
      configSource,
      inherited: inheritedSettings(global, project, baseEffective),
      overrides,
      effective,
      hiddenOverrides: hiddenOverrideKeys(effective.engine, overrides),
      overridesSummary: summarizeOverrides(overrides, effective.engine),
      ...snapshotFields(snapshot),
    };
  }

  function save(conversationId, overrides, meta = {}) {
    const id = normalizeId(conversationId);
    const file = filename(id);
    const existing = readRecord(file);
    const previousOverrides = normalizeOverrides(existing?.overrides ?? {});
    let alias = existing && typeof existing.alias === 'string' ? normalizeAlias(existing.alias) : '';
    if (Object.hasOwn(meta ?? {}, 'alias')) alias = normalizeAlias(meta.alias);
    let parsed;
    if (overrides === null) {
      parsed = normalizeOverrides({});
    } else if (overrides === undefined) {
      parsed = previousOverrides;
    } else {
      let merged = { ...previousOverrides };
      for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) merged[key] = value;
      }
      parsed = normalizeOverrides(merged);
    }
    if (meta?.pruneHidden && !isEmpty(parsed)) {
      const base = baseFor(meta?.workspace ?? existing?.workspace);
      const engine = engineFor(parsed, base.overrides ?? null, base.global ?? {});
      for (const key of hiddenOverrideKeys(engine, parsed)) parsed[key] = null;
      parsed = normalizeOverrides(parsed);
    }
    const empty = isEmpty(parsed);
    if (empty && !alias) {
      rmSync(file, { force: true });
      return get(id, { workspace: meta?.workspace ?? existing?.workspace });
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
    };
    delete record.pruneHidden;
    if (alias) record.alias = alias;
    else delete record.alias;
    if (empty) delete record.overrides;
    else record.overrides = parsed;
    writeJson(file, record);
    return get(id, { workspace: meta?.workspace ?? existing?.workspace });
  }

  function list(recentJobs = []) {
    const entries = new Map();
    const ensure = (value) => {
      if (typeof value !== 'string' || !uuid.test(value)) return null;
      const id = value.toLowerCase();
      if (!entries.has(id)) {
        entries.set(id, {
          conversationId: id, workspace: '', updatedAt: 0, saved: false, alias: '',
          titles: {}, overrides: null, archived: false, pinned: false, runState: '', updateTime: null,
        });
      }
      return entries.get(id);
    };
    const merge = (id, patch = {}) => {
      const entry = ensure(id);
      if (!entry) return;
      if (patch.saved) entry.saved = true;
      if (typeof patch.workspace === 'string' && patch.workspace && !entry.workspace) entry.workspace = patch.workspace;
      if (Number.isFinite(patch.updatedAt)) entry.updatedAt = Math.max(entry.updatedAt, patch.updatedAt);
      if (patch.alias !== undefined) entry.alias = patch.alias;
      if (patch.overrides !== undefined) entry.overrides = patch.overrides;
      if (patch.title) {
        if (!entry.titles[patch.titlePriority]) entry.titles[patch.titlePriority] = patch.title;
      }
      for (const key of ['archived', 'pinned', 'runState', 'updateTime']) {
        if (patch[key] !== undefined) entry[key] = patch[key];
      }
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
        const overrides = isConversation ? normalizeOverrides(record.overrides ?? {}) : null;
        merge(id, {
          workspace: record.workspace,
          title: record.title,
          titlePriority: isConversation ? 'local' : 'session',
          updatedAt: maxNumber(record.updatedAt, statMtime(file)),
          saved: isConversation && !isEmpty(overrides),
          ...(isConversation ? {
            overrides,
            alias: normalizeAlias(record.alias ?? ''),
          } : {}),
        });
      }
    }

    for (const [id, snapshot] of Object.entries(readSnapshot())) {
      merge(id, {
        title: snapshot.title,
        titlePriority: 'snapshot',
        ...(snapshot.updatedAt > 0 && { updatedAt: snapshot.updatedAt }),
        ...snapshotFields(snapshot),
      });
    }

    const jobs = Array.isArray(recentJobs) ? recentJobs : recentJobs?.items ?? [];
    for (const job of jobs) {
      const updatedAt = firstNumber(job?.updatedAt, job?.finishedAt, job?.createdAt);
      const title = typeof job?.title === 'string' && job.title
        ? job.title : titleFromPrompt(job?.plan);
      merge(job?.conversationId, { workspace: job?.workspace, title, titlePriority: 'job', updatedAt });
    }

    const bases = new Map();
    const baseForCached = (workspace) => {
      const key = workspace || '';
      if (!bases.has(key)) bases.set(key, baseFor(key));
      return bases.get(key);
    };
    const result = [];
    for (const entry of entries.values()) {
      const base = baseForCached(entry.workspace);
      const overrides = entry.overrides ?? normalizeOverrides({});
      const engine = engineFor(overrides, base.overrides ?? null, base.global ?? {});
      result.push({
        conversationId: entry.conversationId,
        workspace: entry.workspace,
        title: entry.titles.snapshot || entry.titles.local || entry.titles.session || entry.titles.job || '',
        updatedAt: entry.updatedAt,
        saved: entry.saved,
        alias: entry.alias,
        configSource: entry.saved ? 'conversation' : baseSource(base),
        hiddenOverrides: hiddenOverrideKeys(engine, overrides),
        overridesSummary: summarizeOverrides(overrides, engine),
        archived: entry.archived,
        pinned: entry.pinned,
        runState: entry.runState,
        updateTime: entry.updateTime,
      });
    }
    result.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.conversationId.localeCompare(b.conversationId));
    return result;
  }

  function pruneArchived() {
    const snapshot = readSnapshot();
    const removed = [];
    for (const [id, entry] of Object.entries(snapshot)) {
      if (!entry.archived) continue;
      let touched = false;
      for (const file of [path.join(sessionsFolder, id + '.json'), filename(id)]) {
        if (!existsSync(file)) continue;
        rmSync(file, { force: true });
        touched = true;
      }
      if (touched) removed.push(id);
    }
    return removed;
  }

  return { get, save, list, pruneArchived };
}
