import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMap, isScalar, isSeq } from 'yaml';

const piAdapter = '@deepseek-ai/dsh-llm-pi-ai';
const officialAdapter = '@deepseek-ai/dsh-llm-deepseek-api-key';
const sensitive = /(?:^|[^\p{Letter}\p{Number}])(?:sk|pk|ghp|gho|github_pat|bearer|secret|private|password|token|auth|api[ _-]?key|key)(?:[^\p{Letter}\p{Number}]|$)|[a-z0-9]{24,}/iu;

// The first slash separates the provider. Subsequent slashes belong to the
// model ID (including Magpie routing groups). Never treat IDs as file paths.
export function isDshModel(value) {
  if (typeof value !== 'string' || value.length > 201 || sensitive.test(value)) return false;
  const slash = value.indexOf('/');
  return slash > 0 && slash <= 100 && value.length - slash <= 101 &&
    /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:[/:][a-z0-9][a-z0-9._-]*)*$/i.test(value);
}

export function modelId(provider, model) {
  if (typeof provider !== 'string' || provider.includes('/') || typeof model !== 'string') return '';
  const value = provider + '/' + model;
  return isDshModel(value) ? value : '';
}

function safeName(value) {
  if (typeof value !== 'string' || value.length > 100 || sensitive.test(value) ||
      !/^[\p{L}\p{N}][\p{L}\p{N} ._()·—–+,/-]*$/u.test(value) || value.includes('//')) return '';
  return value.trim();
}

export function scalar(row, name) {
  const value = row?.get(name, true);
  if (value === undefined) return undefined;
  return isScalar(value) && !value.tag ? value.value : null;
}

export function plain(value) {
  return isMap(value) && !value.tag && !value.has('<<');
}

export function profileRow(rows, id) {
  const matches = rows.filter((item) => isMap(item) && scalar(item, 'id') === id);
  return matches.length === 1 && plain(matches[0]) ? matches[0] : undefined;
}

// A standalone provider row replaces, rather than merges with, the adapter
// dictionary entry in profile order. Credential checks use this same map.
export function piProviders(rows) {
  const routes = new Map();
  let adapter = false;
  for (const row of rows) {
    if (!isMap(row)) continue;
    const name = scalar(row, 'name');
    if (name !== piAdapter && name !== piAdapter + '/provider') continue;
    const disabled = scalar(row, 'disabled');
    if (disabled === true) continue;
    if (!plain(row) || ![undefined, false].includes(disabled)) return;
    const config = row.get('config', true);
    if (name === piAdapter) {
      if (adapter) return;
      adapter = true;
      if (config === undefined) continue;
      if (!plain(config)) return;
      const providers = config.get('providers', true);
      if (providers === undefined) continue;
      if (!plain(providers)) return;
      for (const { key, value } of providers.items) {
        if (!isScalar(key) || key.tag || typeof key.value !== 'string') return;
        routes.set(key.value, value);
      }
    } else {
      const provider = plain(config) && scalar(config, 'provider');
      if (typeof provider !== 'string') return;
      routes.set(provider, config);
    }
  }
  if (adapter) return routes;
}

// The headless dump omits the API adapter's built-in catalog. Only use the
// defaults verified in @deepseek-ai/dsh-llm-deepseek/src/models.ts for this
// exact installation. Do not import CLI code or request a network listing.
async function officialDefaults(cli) {
  if (!cli) return [];
  const bin = path.dirname(cli);
  const modules = path.basename(bin) === '.bin' ? path.dirname(bin)
    : path.join(bin, path.basename(bin) === 'bin' ? '..' : '.', 'node_modules');
  const harness = path.join(modules, '@deepseek-ai', 'dsh');
  for (const root of [path.join(harness, 'node_modules'), modules]) {
    try {
      const file = path.join(root, '@deepseek-ai', 'dsh-llm-deepseek', 'package.json');
      const pkg = JSON.parse(await readFile(file, 'utf8'));
      if (pkg.name !== '@deepseek-ai/dsh-llm-deepseek' || pkg.version !== '0.3.0-rc.2') break;
      return [
        { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ];
    } catch (error) {
      if (error.code !== 'ENOENT') break;
    }
  }
  return [];
}

export async function dshCatalog(doc, cli) {
  if (!doc || doc.errors.length || !isSeq(doc.contents)) throw new Error('无法读取 DeepSeek Harness 的 headless 配置。');
  const rows = doc.contents.items;
  const row = profileRow(rows, 'agent-default-model');
  const config = row?.get('config', true);
  const current = plain(config) && [undefined, false].includes(scalar(row, 'disabled'))
    ? modelId(scalar(config, 'provider'), scalar(config, 'model')) : '';
  const models = new Set();
  const names = {};
  function add(provider, model, label) {
    const full = modelId(provider, model);
    if (!full || models.has(full)) return;
    models.add(full);
    const name = safeName(label);
    if (name) names[full] = name;
  }
  function addConfigured(provider, list) {
    if (!isSeq(list) || list.tag) return;
    for (const item of list.items) {
      if (plain(item)) add(provider, scalar(item, 'id'), scalar(item, 'name'));
    }
  }
  // If a route relies on a dynamic or built-in catalog, its configured
  // default is the only local evidence. Never invent other selectable IDs.
  function addCurrent(provider) {
    if (current && scalar(config, 'provider') === provider) add(provider, scalar(config, 'model'));
  }
  for (const [provider, route] of piProviders(rows) ?? []) {
    if (!plain(route) || provider === 'deepseek-official' || provider === 'deepseek-account') continue;
    if (route.has('models')) addConfigured(provider, route.get('models', true));
    else addCurrent(provider);
  }
  const active = (name) => rows.filter((entry) => plain(entry) && scalar(entry, 'name') === name &&
    [undefined, false].includes(scalar(entry, 'disabled')));
  const official = active(officialAdapter);
  if (official.length === 1) {
    const options = official[0].get('config', true);
    const provider = 'deepseek-official';
    if (plain(options) && options.has('models')) addConfigured(provider, options.get('models', true));
    else if (options === undefined || plain(options)) {
      if (!options?.has('baseURL')) {
        for (const entry of await officialDefaults(cli)) add(provider, entry.id, entry.name);
      }
      addCurrent(provider);
    }
  }
  if (active('@deepseek-ai/dsh-llm-deepseek-account').length === 1) addCurrent('deepseek-account');
  const team = profileRow(rows, 'agent-team');
  const board = team?.get('config', true);
  const defaultTeam = plain(board) && [undefined, false].includes(scalar(team, 'disabled')) &&
    scalar(board, 'defaultEnabled') === true;
  return { models: [...models], names, defaultModel: models.has(current) ? current : '', ...(defaultTeam && { defaultTeam }) };
}
