import { execFile, spawn } from 'node:child_process';
import { constants, copyFileSync, existsSync, statSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isMap, isScalar, isSeq, parseDocument, stringify } from 'yaml';
import { checkDshCredential } from './dsh-credentials.mjs';
import { dshCatalog, isDshModel } from './dsh-models.mjs';
import { readyFile } from '../skills/opencode-execute/guard/test-writes.mjs';
import { dshIssue } from './dsh-errors.mjs';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const shellTools = new Set(['bash', 'powershell', 'shell']);

export function findDsh(env = process.env) {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter);
  for (const dir of dirs) {
    const root = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(root) || /["\r\n]/.test(root)) continue;
    for (const name of windows ? ['dsh.exe', 'dsh.cmd'] : ['dsh']) {
      const file = path.join(root, name);
      try {
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
      } catch { /* Skip unreadable PATH entries. */ }
    }
  }
  return '';
}

function requireDsh(env) {
  const file = findDsh(env);
  if (!file) throw new Error('未找到 DeepSeek Harness CLI，请先将 dsh 加入 PATH。');
  return file;
}

// Only static switches and quoted, single-pass path variables reach cmd.exe.
// In particular the plan and the OpenCode model are never command arguments.
function command(file, env, mode, patch) {
  // Match the profile's deployment default to the per-session CLI preset.
  const version = mode === 'version';
  const options = { env: version ? env : { ...env, DSH_PERMISSION_MODE: 'workspace-write' }, windowsHide: true };
  const args = version ? ['--version'] : mode === 'dump' ? ['--profile', 'headless', '--dump-config'] : [
    '--profile', 'headless', '--patch', patch,
    '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--json', '-',
  ];
  if (!windows || !file.endsWith('.cmd')) return { file, args, options };
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  options.windowsVerbatimArguments = true;
  options.env = { ...options.env, EXECUTOR_DSH_CMD: file, EXECUTOR_DSH_PATCH: patch ?? '' };
  const switches = args.map((arg) => arg === patch ? '"%EXECUTOR_DSH_PATCH%"' : arg);
  return { file: cmd, args: ['/d', '/v:off', '/s', '/c', '""%EXECUTOR_DSH_CMD%" ' + switches.join(' ') + '"'], options };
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
      if (problem || code !== 0) reject(new Error(problem || '无法读取 DeepSeek Harness 的 headless 配置。'));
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
    if (dshEffort != null || dshModel) {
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
      result.push({ id, config });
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
    throw new Error('无法保留 DeepSeek Harness 当前模型或团队配置，请检查 headless 配置或改用引擎默认设置。');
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
  if (dshModel || dshEffort != null || dshTeam != null) {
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

// Some Harness versions can skip an optional plugin at launch. Withhold the
// task until the guard itself confirms registration, even in that case.
function submitWhenGuarded(child, scratch, prompt) {
  const marker = path.join(scratch, readyFile);
  let watcher;
  let pending = true;
  // On Windows a cold start can take over 30 seconds while plugins are being loaded.
  const timer = setTimeout(fail, 90_000);
  function dispose() {
    pending = false;
    clearTimeout(timer);
    watcher?.close();
  }
  function fail() {
    if (!pending) return;
    dispose();
    child.stdin.end();
    child.emit('error', new Error('DeepSeek Harness 未加载禁写测试代码的工具钩子，未发送任务。'));
  }
  function check() {
    if (!pending || !existsSync(marker)) return;
    dispose();
    child.stdin.end(prompt, 'utf8');
  }
  child.once('close', fail);
  try {
    watcher = watch(scratch, check).on('error', fail);
    check();
  } catch {
    setImmediate(fail);
  }
}

export async function startDsh({ workspace, env = process.env, prompt, noTestCode = false,
  dshModel, dshEffort, dshTeam, maxOutputTokens, stopRequested = () => false }) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('DeepSeek Harness 任务不能为空。');
  const scratch = env.OPENCODE_TASK_TEMP;
  if (stopRequested()) throw new Error('已取消 DeepSeek Harness 交接。');
  const cli = requireDsh(env);
  const patch = await taskPatch(cli, workspace, env, { noTestCode, dshModel, dshEffort, dshTeam, maxOutputTokens, stopRequested });
  const { file, args, options } = command(cli, env, 'run', patch);
  const child = spawn(file, args, { ...options, cwd: workspace, stdio: 'pipe' });
  child.stdin.on('error', () => child.emit('error', new Error('DeepSeek Harness 无法接收任务。')));
  if (noTestCode) submitWhenGuarded(child, scratch, prompt);
  else child.stdin.end(prompt, 'utf8');
  return child;
}

// Headless reports shell failures as a trailing marker in the model-facing
// output. A completed tool alone never supplies an exit code or a test pass.
function toolResult(call, event) {
  const state = { input: call.input, status: event.status === 'completed' && !event.error ? 'completed' : 'error' };
  if (shellTools.has(call.tool) && !event.truncated && typeof event.result === 'string') {
    const marker = event.result.match(/(?:^|\n)\[exit code: (-?\d+|null)\]\s*$/);
    if (marker && marker[1] !== '0') {
      state.status = 'error';
      if (Number.isSafeInteger(Number(marker[1]))) state.exitCode = Number(marker[1]);
    }
  }
  return state;
}

// See @deepseek-ai/dsh-headless/src/json-stream.ts. Only the final event
// contains the complete answer. Intermediate text and thinking stay in logs.
export function dshStream() {
  const calls = new Map();
  let sessionId;
  let finished = false;
  let problem = '';
  let issue = '';
  let turnIssue = '';
  function error(message, detail = '') {
    issue ||= detail;
    problem ||= message;
    return { type: 'error', error: { message: 'DeepSeek Harness · ' + (issue || problem) } };
  }
  function observe(event) {
    if (!event || typeof event !== 'object') return null;
    if (finished) return error('结束事件后仍收到数据，无法确认任务状态。');
    switch (event.type) {
      case 'session':
        if (sessionId || typeof event.sessionId !== 'string' || !event.sessionId || event.truncated) {
          return error('会话编号缺失或重复。');
        }
        sessionId = event.sessionId;
        return { type: 'executor_ready', sessionId };
      case 'status':
        if (event.phase === 'step_start') return { type: 'step_start' };
        if (event.phase === 'step_end') return { type: 'step_finish' };
        // Recover a cause if final is absent or its details were truncated.
        if (event.phase === 'turn_end') {
          turnIssue = event.reason?.kind === 'error' ? dshIssue(event.reason.error) : '';
        }
        return null;
      case 'thinking': return { type: 'reasoning' };
      case 'tool_call': {
        if (typeof event.callId !== 'string' || typeof event.tool !== 'string') return null;
        const call = { tool: event.tool === 'pwsh' ? 'powershell' : event.tool,
          input: event.truncated ? undefined : event.input };
        calls.set(event.callId, call);
        return { type: 'tool_use', part: { tool: call.tool, callID: event.callId, state: { status: 'running' } } };
      }
      case 'tool_result': {
        const call = calls.get(event.callId);
        if (!call) return null;
        calls.delete(event.callId);
        return { type: 'tool_use', part: { tool: call.tool, callID: event.callId, state: toolResult(call, event) } };
      }
      case 'error':
        return error('执行异常，请检查 Harness 配置。', dshIssue(event.error) || dshIssue(event));
      case 'final': {
        finished = true;
        if (!sessionId || event.sessionId !== sessionId) return error('结束事件与当前会话不匹配。');
        const kind = event.reason?.kind;
        if (kind === 'error') return error('模型请求失败，请检查供应商设置。', dshIssue(event.reason.error) || turnIssue);
        if (kind !== 'completed') {
          const known = ['aborted', 'interrupted', 'max-tokens', 'blocked', 'forked'].includes(kind);
          return error('任务未完成，结束原因 ' + (known ? kind : '未知') + '。');
        }
        if (event.truncated || typeof event.text !== 'string') return error('最终报告不完整。');
        return problem ? null : { type: 'text', text: event.text, sessionId };
      }
      default: return null;
    }
  }
  function failure(exitCode, signal, stderr = '') {
    if (finished && !problem && !signal && exitCode === 0) return '';
    const detail = issue || turnIssue || dshIssue(stderr) || problem;
    if (detail) return 'DeepSeek Harness · ' + detail;
    if (signal || exitCode !== 0) return 'DeepSeek Harness 异常退出（' + (signal ?? exitCode ?? '未知') + '）。';
    return finished ? '' : 'DeepSeek Harness 未返回最终完成事件。';
  }
  return { observe, failure };
}
