import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './jobs.mjs';
import { engineOptions, outputTokenKey, outputTokenKeys } from './engines.mjs';

export function projectStore(root, schema, defaults) {
  const folder = path.join(root, 'projects');
  const empty = { paused: false, model: null, outputDirectory: null };
  const key = (workspace) => createHash('sha256').update(workspace.toLowerCase()).digest('hex');
  const filename = (workspace) => path.join(folder, key(workspace) + '.json');

  function get(workspace, { engine: requestedEngine } = {}) {
    const file = filename(workspace);
    const saved = existsSync(file);
    const overrides = saved ? schema.parse(readJson(file).overrides) : empty;
    const global = defaults();
    // A single retry may use a different engine without changing the saved choice.
    const engine = requestedEngine ?? overrides.engine ?? global.engine;
    const configSource = saved ? 'project' : 'global';
    return {
      workspace, saved, global, overrides, configSource,
      effective: {
        enabled: global.enabled && !overrides.paused,
        engine,
        maxOutputTokens: overrides[outputTokenKey(engine)] ?? global[outputTokenKey(engine)],
        // Keep the inactive engines' choices out of the task snapshot.
        model: engine === 'opencode' ? overrides.model ?? global.model : '',
        ...engineOptions(engine, overrides, global),
        outputDirectory: overrides.outputDirectory ?? global.outputDirectory,
        ...(overrides.verifier && { verifier: overrides.verifier }),
      },
    };
  }

  function save(workspace, overrides) {
    const file = filename(workspace);
    if (overrides && existsSync(file)) {
      // Older panels omit fields they don't know. Preserve those overrides.
      overrides = { ...schema.parse(readJson(file).overrides), ...overrides };
    }
    if (!overrides || (!overrides.paused && !overrides.engine && !overrides.verifier &&
        !overrides.dshModel && overrides.dshEffort == null && overrides.dshTeam == null &&
        !overrides.claudeModel && overrides.claudeEffort == null && outputTokenKeys.every(key => overrides[key] == null) &&
        overrides.model === null && overrides.outputDirectory === null)) {
      rmSync(file, { force: true });
    } else {
      mkdirSync(folder, { recursive: true });
      writeJson(file, { workspace, overrides: schema.parse(overrides) });
    }
    return get(workspace);
  }

  function list(recent) {
    const entries = new Map();
    for (const workspace of recent) entries.set(key(workspace), { workspace, saved: false });
    if (existsSync(folder)) {
      for (const name of readdirSync(folder)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        try {
          const { workspace } = readJson(path.join(folder, name));
          if (key(workspace) + '.json' === name) entries.set(key(workspace), { workspace, saved: true });
        } catch { /* Skip an unreadable entry; other projects remain available. */ }
      }
    }
    return [...entries.values()];
  }
  return { get, save, list };
}
