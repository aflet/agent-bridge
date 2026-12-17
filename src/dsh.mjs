import { execFile, spawn } from 'node:child_process';
import { constants, copyFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isMap, isScalar, isSeq, parseDocument, stringify } from 'yaml';
import { checkDshCredential } from './dsh-credentials.mjs';
import { dshCatalog, isDshModel } from './dsh-models.mjs';
import { readyFile } from '../skills/opencode-execute/guard/test-writes.mjs';
import { cliCommand, findCli } from './cli.mjs';

const exec = promisify(execFile);
const windows = process.platform === 'win32';

export const findDsh = env => findCli('dsh', env);

function requireDsh(env) {
  const file = findDsh(env);
  if (!file) throw new Error('未找到 DeepSeek Harness CLI，请先将 dsh 加入 PATH。');
  return file;
}

function command(file, env, mode, patch) {
  const args = mode === 'version' ? ['--version'] : ['--profile', 'acp',
    ...(mode === 'dump' ? ['--dump-config'] : ['--patch', patch])];
  return cliCommand(file, args, mode === 'version' ? env : { ...env, DSH_PERMISSION_MODE: 'workspace-write' });
}

export async function probeDsh({ workspace, env = process.env } = {}) {
  const { file, args, options } = command(requireDsh(env), env, 'version');
  try {
    const { stdout } = await exec(file, args, { ...options, cwd: workspace, timeout: 20_000, maxBuffer: 65_536 });
    const version = stdout.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/)?.[1];
    if (version) return version;
  } catch (error) {
    // Do not surface arbitrary CLI output in the settings panel.
    if (error.killed || error.code === 'ETIMEDOUT') {
      throw Object.assign(new Error('读取 DeepSeek Harness 版本超时。'), { code: 'ETIMEDOUT' });
    }
  }
  throw new Error('无法读取 DeepSeek Harness 版本，请检查 dsh --version。');
}

// Inspect the resolved profile without starting an agent. Never send a prompt
// or log stdout, stderr or parser diagnostics from this invocation.
function readProfile(cli, workspace, env, stopRequested) {
  const { file, args, options } = command(cli, env, 'dump');
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, cwd: workspace, stdio: ['ignore', 'pipe', 'ignore'] });
    let problem;
    let output = '';
    function stop(reason) {
      if (problem) return;
      problem = reason;
      // A .cmd grandchild may still own the pipe after the launcher exits.
      // No further config bytes can be used once this inspection is cancelled.
      child.stdout.destroy();
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (!windows) return child.kill();
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill();
      });
    }
    const timer = setTimeout(() => stop('读取 DeepSeek Harness 配置超时。'), 20_000);
    const control = setInterval(() => { if (stopRequested()) stop('已取消读取 DeepSeek Harness 配置。'); }, 250);
    child.on('error', () => { problem ||= '无法启动 DeepSeek Harness 配置读取。'; });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (problem) return;
      if (output.length + chunk.length > 2_097_152) stop('DeepSeek Harness 配置过大。');
      else output += chunk;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearInterval(control);
      if (problem || code !== 0) reject(new Error(problem || '无法读取 DeepSeek Harness 的 ACP 配置。'));
      else resolve(output);
    });
  });
}

// Use the same profile for the preflight and any task-specific overrides.
// A custom CLI without profile inspection may still run with its defaults.
async function inspectProfile(cli, workspace, env, stopRequested) {
  try {
    const source = await readProfile(cli, workspace, env, stopRequested);
    return parseDocument(source, { logLevel: 'silent' });
  } catch {
    if (stopRequested()) throw new Error('已取消读取 DeepSeek Harness 配置。');
    return null;
  }
}

export async function listDshModels({ workspace, env = process.env } = {}) {
  const cli = requireDsh(env);
  return dshCatalog(await inspectProfile(cli, workspace, env, () => false), cli);
}

export async function probeDshCredential({ workspace, env = process.env, dshModel } = {}) {
  const cli = requireDsh(env);
  const profile = await inspectProfile(cli, workspace, env, () => false);
  return checkDshCredential(profile, { workspace, env, dshModel, cli });
}

// A Cordis patch replaces the whole config of a targeted row. Retain the
// original sibling fields and reject unknown schemas or dynamic expressions
// instead of silently changing the model or copying unrelated settings.
function overrides(doc, dshEffort, dshTeam, dshModel) {
  try {
    if (!doc || doc.errors.length || !isSeq(doc.contents)) throw new Error();
    function configOf(id, fields) {
      const rows = doc.contents.items.filter((row) => isMap(row) && row.get('id') === id);
      if (rows.length !== 1 || rows[0].get('disabled')) throw new Error();
      const config = rows[0].get('config', true);
      if (config === undefined) return {};
      if (!isMap(config) || config.tag || config.items.some(({ key, value }) =>
        !isScalar(key) || !fields.includes(key.value) || !isScalar(value) || value.tag)) throw new Error();
      return config.toJSON();
    }
    const result = [];
    const hasAcp = doc.contents.items.some(row => isMap(row) && row.get('id') === 'acp');
    if (dshEffort != null || dshModel || hasAcp) {
      const id = 'agent-default-model';
      const config = configOf(id, ['provider', 'model', 'reasoningEffort']);
      if (![config.provider, config.model].every((value) => typeof value === 'string' && value.trim())) throw new Error();
      if (dshModel) {
        const slash = dshModel.indexOf('/');
        config.provider = dshModel.slice(0, slash);
        config.model = dshModel.slice(slash + 1);
      }
      if (dshEffort != null) config.reasoningEffort = dshEffort;
      if (config.reasoningEffort != null && typeof config.reasoningEffort !== 'string') throw new Error();
      if (dshModel || dshEffort != null) result.push({ id, config });
      // Harness ships a separate hard-coded ACP route. Start the session on
      // the same provider/model that the credential check and subagents use.
      if (hasAcp) {
        const acp = configOf('acp', ['provider', 'model', 'sessionListPageSize']);
        if (acp.sessionListPageSize != null && (!Number.isSafeInteger(acp.sessionListPageSize) || acp.sessionListPageSize < 1)) throw new Error();
        if (acp.provider !== config.provider || acp.model !== config.model) {
          result.push({ id: 'acp', config: { ...acp, provider: config.provider, model: config.model } });
        }
      }
    }
    if (dshTeam != null) {
      const id = 'agent-team';
      // A profile without a team board can still run with delegation disabled.
      if (!dshTeam && !doc.contents.items.some(row => isMap(row) && row.get('id') === id && !row.get('disabled'))) return result;
      const config = configOf(id, ['maxTasks', 'defaultEnabled']);
      if (config.maxTasks != null && (!Number.isSafeInteger(config.maxTasks) || config.maxTasks <= 0)) throw new Error();
      result.push({ id, config: { ...config, defaultEnabled: dshTeam } });
    }
    return result;
  } catch {
    throw new Error('无法保留 DeepSeek Harness 当前模型或团队配置，请检查 ACP 配置或改用引擎默认设置。');
  }
}

function addTaskPlugin(scratch, noTestCode, maxOutputTokens, dshTeam) {
  if (existsSync(path.join(scratch, readyFile))) {
    throw new Error('无法初始化 DeepSeek Harness 禁写测试代码的任务目录。');
  }
  for (const name of ['dsh.mjs', 'test-writes.mjs']) {
    copyFileSync(new URL('../skills/opencode-execute/guard/' + name, import.meta.url),
      path.join(scratch, name), constants.COPYFILE_EXCL);
  }
  return { insert: [{
    id: noTestCode ? 'executor-no-test-code' : 'executor-output-limit', name: './dsh.mjs',
    ...(maxOutputTokens != null &&
      { config: { noTestCode, maxOutputTokens, observeTeam: true, disableTeam: dshTeam === false } }),
  }] };
}

async function taskPatch(cli, workspace, env, { noTestCode, dshModel, dshEffort, dshTeam, maxOutputTokens, stopRequested }) {
  const scratch = env.OPENCODE_TASK_TEMP;
  if (!scratch || !path.isAbsolute(scratch)) throw new Error('缺少 DeepSeek Harness 任务临时目录。');
  if (dshModel != null && dshModel !== '' && !isDshModel(dshModel)) throw new Error('DeepSeek Harness 模型选项无效。');
  if (dshEffort != null && !['off', 'low', 'high', 'max'].includes(dshEffort)) {
    throw new Error('DeepSeek Harness 推理等级无效。');
  }
  if (dshTeam != null && typeof dshTeam !== 'boolean') throw new Error('DeepSeek Harness 团队协作选项无效。');
  // The executor already has the plan title. Avoid a separate title inference.
  const rows = [{ id: 'session-title-llm', disabled: true }];
  const profile = await inspectProfile(cli, workspace, env, stopRequested);
  const credential = await checkDshCredential(profile, { workspace, env, dshModel, cli });
  if (credential.status === 'error') throw new Error(credential.message);
  if (dshModel || dshEffort != null || dshTeam != null || (isSeq(profile?.contents) &&
      profile.contents.items.some(row => isMap(row) && row.get('id') === 'acp'))) {
    rows.push(...overrides(profile, dshEffort, dshTeam, dshModel));
  }
  if (stopRequested()) throw new Error('已取消 DeepSeek Harness 交接。');
  if (noTestCode || maxOutputTokens != null) {
    rows.push(addTaskPlugin(scratch, noTestCode, maxOutputTokens, dshTeam));
  }
  const patch = path.join(scratch, noTestCode ? 'guard.patch.yml' : 'task.patch.yml');
  writeFileSync(patch, stringify(rows, { lineWidth: 0 }), { flag: 'wx' });
  return patch;
}

export async function dshLaunch({ workspace, env = process.env, stopRequested = () => false, ...settings }) {
  if (stopRequested()) throw new Error('已取消 DeepSeek Harness 交接。');
  const cli = requireDsh(env);
  const patch = await taskPatch(cli, workspace, env, { noTestCode: false, ...settings, stopRequested });
  return command(cli, env, 'acp', patch);
}
