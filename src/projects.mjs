import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './jobs.mjs';

export function projectStore(root, schema, defaults) {
  const folder = path.join(root, 'projects');
  const empty = { paused: false, model: null, outputDirectory: null };
  const key = (workspace) => createHash('sha256').update(workspace.toLowerCase()).digest('hex');
  const filename = (workspace) => path.join(folder, key(workspace) + '.json');

  function get(workspace) {
    const file = filename(workspace);
    const saved = existsSync(file);
    const overrides = saved ? schema.parse(readJson(file).overrides) : empty;
    const global = defaults();
    return {
      workspace, saved, global, overrides,
      effective: {
        enabled: global.enabled && !overrides.paused,
        model: overrides.model ?? global.model,
        outputDirectory: overrides.outputDirectory ?? global.outputDirectory,
        ...(overrides.verifier && { verifier: overrides.verifier }),
      },
    };
  }

  function save(workspace, overrides) {
    const file = filename(workspace);
    if (overrides && overrides.verifier === undefined && existsSync(file)) {
      const prior = schema.parse(readJson(file).overrides).verifier;
      if (prior !== undefined) overrides = { ...overrides, verifier: prior };
    }
    if (!overrides || (!overrides.paused && overrides.model === null && overrides.outputDirectory === null && !overrides.verifier)) {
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
