import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { isSeq } from 'yaml';
import { dshMissingCredential } from './dsh-errors.mjs';
import { dshCatalog, isDshModel, modelId, piProviders, plain, profileRow, scalar } from './dsh-models.mjs';

const officialKey = 'DEEPSEEK_API_KEY';
const unknown = (reason) => ({ status: 'warning', message: reason + '，无法在本机确认凭据。' });
const invalid = (unreadable = false) => ({ status: 'error', invalidModel: true, message: unreadable
  ? '无法核对所选 Harness 模型，请检查 ACP 配置后重试。'
  : '所选 Harness 模型不在当前 ACP 模型列表中，请刷新列表并重新选择。' });

// Match the ACP launch environment without applying .env to this process
// or returning a secret, path, parser diagnostic, or masked preview to the UI.
function field(values, name) {
  if (process.platform !== 'win32') return Object.hasOwn(values, name) ? values[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(values).findLast((item) => item.toUpperCase() === upper);
  return match === undefined ? undefined : values[match];
}

function presence(values, key) {
  const value = field(values, key);
  if (value === undefined) return 'absent';
  return value.trim() ? 'present' : 'empty';
}

async function filePresence(directory, key) {
  const file = path.join(directory, '.env');
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return 'unknown';
    return presence(parseEnv(await readFile(file, 'utf8')), key);
  } catch (error) {
    return error.code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

function harnessHome(workspace, env) {
  const home = field(env, 'DSH_HOME');
  if (!home?.trim()) return path.join(homedir(), '.dsh');
  if (home === '~' || /^~[\\/]/.test(home)) return path.join(homedir(), home.slice(2));
  return path.resolve(workspace || process.cwd(), home);
}

function piCredential(rows, provider, model) {
  const route = piProviders(rows)?.get(provider);
  if (!plain(route)) return;
  const models = route.get('models', true);
  // Catalog-backed providers can omit models. An explicit catalog replaces it.
  if (models !== undefined && (!isSeq(models) || models.tag ||
      !models.items.some((item) => plain(item) && scalar(item, 'id') === model))) return;
  const ref = scalar(route, 'apiKeyEnv');
  // No explicit reference means pi-ai can use a native login or ambient auth.
  if (typeof ref === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(ref)) return ref;
}

function deepSeekCredential(route) {
  const options = route?.get('config', true);
  if (!route || ![undefined, false].includes(scalar(route, 'disabled')) ||
      scalar(route, 'name') !== '@deepseek-ai/dsh-llm-deepseek-api-key' ||
      (options !== undefined && (!plain(options) ||
        ![undefined, officialKey].includes(scalar(options, 'apiKeyEnv'))))) return;
  return officialKey;
}

export async function checkDshCredential(doc, { workspace, env = process.env, dshModel, cli } = {}) {
  const selected = dshModel != null && dshModel !== '';
  if (selected && !isDshModel(dshModel)) return invalid();
  if (!doc || doc.errors.length || !isSeq(doc.contents)) return selected ? invalid(true) : unknown('无法读取 ACP 配置');
  const row = (id) => profileRow(doc.contents.items, id);
  const model = row('agent-default-model');
  const config = model?.get('config', true);
  if (!model || ![undefined, false].includes(scalar(model, 'disabled')) || !plain(config)) {
    return selected ? invalid(true) : unknown('默认模型配置不可用');
  }
  let provider = scalar(config, 'provider');
  let id = scalar(config, 'model');
  if (![provider, id].every((value) => typeof value === 'string' && value.trim())) {
    return selected ? invalid(true) : unknown('供应商或模型使用动态配置');
  }
  if (selected) {
    // Revalidate against the same fresh dump used for the patch, never a UI
    // cache. A removed selection must not silently fall back to the default.
    if (!(await dshCatalog(doc, cli)).models.includes(dshModel)) return invalid();
    const slash = dshModel.indexOf('/');
    provider = dshModel.slice(0, slash);
    id = dshModel.slice(slash + 1);
  }
  const thirdParty = provider !== 'deepseek-official';
  const full = modelId(provider, id);
  const label = full && full + ' · ';
  if (thirdParty && !label) return unknown('无法核对供应商或模型标识');
  const key = thirdParty ? piCredential(doc.contents.items, provider, id) : deepSeekCredential(row('llm-deepseek'));
  if (!key) return unknown('模型或认证方式不在可核对的配置中');
  // A configured credential store can supply the key at request time. Its
  // presence confirms neither a saved credential nor a successful sign-in.
  const store = row('credentials');
  const disabled = scalar(store, 'disabled');
  if (scalar(store, 'name') === '@deepseek-ai/dsh-credentials-local' && [undefined, false].includes(disabled)) {
    return { status: 'info', message: label + '已检测到 Harness 凭据管理服务，无法在本机确认凭据有效性。若模型可以正常执行，则无需处理。' };
  }
  if (disabled !== true) return unknown(label + '当前配置可能使用托管凭据');
  let state = presence(env, key);
  if (state === 'absent' && workspace) state = await filePresence(workspace, key);
  if (state === 'absent') state = await filePresence(harnessHome(workspace, env), key);
  if (state === 'unknown') return unknown(label + '环境文件不可读或不适合检查');
  const what = thirdParty ? '当前供应商凭据' : officialKey;
  if (state === 'present') return { status: 'ok', message: label + '已配置 ' + what + '。未验证密钥有效性或模型连接。' };
  const problem = state === 'empty' ? 'MISSING_CREDENTIAL · ' + what + ' 为空。请移除或替换空值，避免覆盖其他配置。'
    : dshMissingCredential(!thirdParty);
  return { status: 'error', message: label + problem, ...(thirdParty && { thirdParty: true }) };
}
