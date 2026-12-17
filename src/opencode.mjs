import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cliCommand, findCli } from './cli.mjs';

const guardPlugin = new URL('../skills/opencode-execute/guard', import.meta.url).href;

// Explicit limits in project config override the dynamic catalog transform.
// Inspect only metadata and never copy credentials or provider options.
async function clampLimits(cli, workspace, env, config, max, signal) {
  const endpoint = '/api/config?location[directory]=' + encodeURIComponent(workspace);
  const { file, args, options } = cliCommand(cli, ['api', 'GET', endpoint, '--standalone'], env);
  const limits = new Map();
  try {
    const { stdout } = await promisify(execFile)(file, args, { ...options, cwd: workspace,
      timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal });
    for (const doc of JSON.parse(stdout)) {
      for (const [provider, data] of Object.entries(doc.info?.providers ?? {})) {
        for (const [id, entry] of Object.entries(data.models ?? {})) {
          const value = entry.limit?.output;
          if (Number.isSafeInteger(value) && value > 0) limits.set(JSON.stringify([provider, id]), value);
        }
      }
    }
  } catch {
    signal?.throwIfAborted();
    // Some versions expose only the dynamic catalog.
  }
  for (const [provider, data] of Object.entries(config.providers ?? {})) {
    for (const [id, entry] of Object.entries(data.models ?? {})) {
      if (entry.limit?.output > 0) limits.set(JSON.stringify([provider, id]), entry.limit.output);
    }
  }
  for (const [key, value] of limits) {
    if (value <= max) continue;
    const [provider, id] = JSON.parse(key);
    let node = config;
    for (const name of ['providers', provider, 'models', id, 'limit']) {
      if (!Object.hasOwn(node, name)) Object.defineProperty(node, name, { value: {}, enumerable: true });
      node = node[name];
    }
    node.output = max;
  }
}

export async function openCodeLaunch({ workspace, env, maxOutputTokens, noTestCode, signal }) {
  const cli = findCli('opencode', env);
  if (!cli) throw new Error('未找到 OpenCode CLI，请将支持 ACP 的 opencode 加入 PATH。');
  const runtime = { ...env };
  if (noTestCode || maxOutputTokens != null) {
    let config;
    try {
      config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
      if (!config || typeof config !== 'object' || Array.isArray(config) ||
          (config.plugins !== undefined && !Array.isArray(config.plugins))) throw new Error();
      if (maxOutputTokens != null) {
        await clampLimits(cli, workspace, env, config, maxOutputTokens, signal);
        runtime.AGENT_BRIDGE_OUTPUT_TOKENS = String(maxOutputTokens);
      }
    } catch {
      throw new Error('无法合并 OpenCode 的 OPENCODE_CONFIG_CONTENT。请检查 JSON 配置和 plugins 列表。');
    }
    config.plugins = [...(config.plugins ?? []).filter(item =>
      (typeof item === 'string' ? item : item?.package) !== guardPlugin), guardPlugin];
    runtime.AGENT_BRIDGE_NO_TEST_CODE = noTestCode ? '1' : '0';
    runtime.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  }
  return cliCommand(cli, ['acp'], runtime);
}
