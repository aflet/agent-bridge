import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import pkg from '../package.json' with { type: 'json' };
import { readyFile } from '../skills/opencode-execute/guard/test-writes.mjs';
import { permissionController } from './permissions.mjs';
import { acpEvents } from './acp-events.mjs';
import { claudeCatalog, claudeChoices, claudeLaunch, claudeIssue } from './claude.mjs';
import { dshLaunch } from './dsh.mjs';
import { dshIssue } from './dsh-errors.mjs';
import { engineName } from './engines.mjs';
import { openCodeLaunch } from './opencode.mjs';

const launch = { opencode: openCodeLaunch, dsh: dshLaunch, claude: claudeLaunch };
const session = methods.agent.session;
const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
class TaskError extends Error {}

export function acpFailure(engine, error, stderr, phase) {
  if (error instanceof TaskError) return error.message;
  const name = engineName(engine);
  if (engine === 'dsh') {
    const issue = dshIssue(error?.data?.error) || dshIssue(error?.data) || dshIssue(error) || dshIssue(stderr);
    if (issue) return name + ' · ' + issue;
  }
  if (engine === 'claude') {
    const issue = claudeIssue([error?.message, error?.data?.message, stderr].join(' '));
    if (issue) return issue;
  }
  if (error?.code === -32800) return name + ' ACP ' + phase + '超时。';
  if (error?.code === -32000 || /authentication required/i.test(error?.message)) return name + ' 需要认证，请核对登录状态和供应商凭据。';
  return name + ' ACP ' + phase + '失败，请检查引擎版本、模型配置和登录状态。';
}

// ACP returns the complete, updated option set after each change. A model
// change can replace the effort choices. Apply them in that order.
export async function configureSession(job, created, request, catalogOnly = false) {
  let options = created.configOptions ?? [];
  async function set(configId, value) {
    if (!value) return;
    const current = () => options.find(option => option.id === configId)?.currentValue;
    if (current() === value) return;
    const issue = engineName(job.engine) + ' 无法确认 ACP 选项 ' + configId + '，未发送任务。';
    if (current() === undefined) throw new TaskError(issue);
    const result = await request(session.setConfigOption, { sessionId: created.sessionId, configId, value });
    options = result.configOptions;
    if (current() !== value) throw new TaskError(issue);
  }
  if (job.engine === 'opencode') {
    const [model, effort] = (job.model || '').split('#');
    await set('mode', 'build');
    await set('model', model);
    await set('effort', effort);
  } else if (job.engine === 'dsh') {
    if (job.dshModel) {
      const slash = job.dshModel.indexOf('/');
      await set('model', JSON.stringify([job.dshModel.slice(0, slash), job.dshModel.slice(slash + 1)]));
    }
    await set('reasoning_effort', job.dshEffort);
  } else {
    // session/new can report a family alias even for an explicitly requested
    // provider model. Confirm listed IDs before reading model-specific effort.
    // Custom IDs outside the picker still use the native session/new option.
    if (job.claudeModel && claudeChoices(options, 'model').some(o => o.value === job.claudeModel)) {
      await set('model', job.claudeModel);
    }
    if (catalogOnly) return claudeCatalog(options);
    if (job.claudeEffort && !claudeChoices(options, 'effort').some(o => o.value === job.claudeEffort)) {
      throw new TaskError('Claude Code 当前模型未提供所选推理等级，请刷新模型列表后重新选择。未发送任务。');
    }
    await set('effort', job.claudeEffort);
    await set('mode', job.permissionMode === 'ask' ? 'default' : 'acceptEdits');
  }
}

async function shutdown(child, closed) {
  child.stdin.end();
  const status = await Promise.race([closed, delay(1800, null, { ref: false })]);
  if (status) return status;
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      try {
        await promisify(execFile)(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      } catch {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    } else child.kill('SIGKILL');
  }
  return closed;
}

// One owned process, one connection, one session and at most one prompt.
// No engine-specific command ever receives the plan or parses a reply.
export async function listClaudeModels({ workspace = homedir(), claudeModel } = {}) {
  const result = await runAcp({ engine: 'claude', workspace, claudeModel }, {
    env: process.env, signal: AbortSignal.timeout(20_000), catalogOnly: true,
  });
  if (!result.catalog) throw new Error('无法读取 Claude Code 模型列表。');
  return result.catalog;
}

export async function runAcp(job, { env, prompt, signal, onChild, onStage, observe, catalogOnly = false }) {
  signal.throwIfAborted();
  const { file, args, options, meta } = await launch[job.engine]({
    ...job, env, signal, catalogOnly, stopRequested: () => signal.aborted,
  });
  signal.throwIfAborted();
  onStage?.('initialize');
  const child = spawn(file, args, { ...options, cwd: job.workspace, stdio: 'pipe' });
  const closed = new Promise(resolve => child.once('close', (code, reason) => resolve({ code, reason })));
  let phase = '初始化';
  let stderr = '';
  let sessionId;
  let canClose = false;
  let pending = false;
  let events;
  let error;
  let cancelTimer;
  const app = client({ name: 'agent-bridge' });
  app.onNotification(methods.client.session.update, ({ params }) => {
    if (pending && !signal.aborted) events.update(params);
  });
  const permissions = permissionController(job);
  const finished = new AbortController();
  app.onRequest(methods.client.session.requestPermission, ({ params }) => {
    if (!pending || params.sessionId !== sessionId || !job.permissionMode) return { outcome: { outcome: 'cancelled' } };
    const toolCall = events.permissionCall(params.toolCall);
    return permissions.request({ ...params, toolCall }, AbortSignal.any([signal, finished.signal, connection.signal]));
  });
  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  child.on('error', () => connection.close());
  child.stdin.on('error', () => connection.close());
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  function cancel() {
    if (!pending) return;
    connection.agent.notify(session.cancel, { sessionId }).catch(() => {});
    cancelTimer = setTimeout(() => connection.close(), 1500);
  }
  signal.addEventListener('abort', cancel, { once: true });
  const request = (method, params) => {
    signal.throwIfAborted();
    return connection.agent.request(method, params, {
      cancellationSignal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]), stopWaitingOnCancel: true,
    });
  };
  let status;
  try {
    onChild?.(child);
    const init = await request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
      clientInfo: { name: 'agent-bridge', version: job.pluginVersion || pkg.version } });
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new TaskError(engineName(job.engine) + ' ACP 协议版本不兼容。');
    canClose = Boolean(init.agentCapabilities?.sessionCapabilities?.close);
    phase = '创建会话';
    onStage?.('session');
    const created = await request(session.new, { cwd: job.workspace, mcpServers: [], ...(meta && { _meta: meta }) });
    sessionId = created.sessionId;
    if (!sessionId?.trim()) throw new TaskError('ACP 未返回有效的会话编号。');
    phase = '设置模型或模式';
    onStage?.('configure');
    const catalog = await configureSession(job, created, request, catalogOnly);
    if (catalogOnly) return { catalog };
    if (job.noTestCode && !existsSync(path.join(env.OPENCODE_TASK_TEMP, readyFile))) {
      throw new TaskError(engineName(job.engine) + ' 未加载禁写测试代码的工具钩子，未发送任务。');
    }
    signal.throwIfAborted();
    events = acpEvents(sessionId, observe);
    observe({ type: 'executor_ready', sessionId });
    phase = '执行任务';
    pending = true;
    const response = await connection.agent.request(session.prompt, { sessionId, prompt: [{ type: 'text', text: prompt }] });
    if (response.stopReason !== 'end_turn') {
      const known = ['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(response.stopReason);
      throw new TaskError(engineName(job.engine) + ' ACP 任务未完成，结束原因 ' + (known ? response.stopReason : 'unknown') + '。');
    }
  } catch (cause) {
    if (!events) onStage?.('interrupted');
    error = cause;
  } finally {
    pending = false;
    finished.abort();
    await permissions.settled();
    signal.removeEventListener('abort', cancel);
    clearTimeout(cancelTimer);
    if (canClose && sessionId && !connection.signal.aborted) {
      await connection.agent.request(session.close, { sessionId }, {
        cancellationSignal: AbortSignal.timeout(2000), stopWaitingOnCancel: true,
      }).catch(() => {});
    }
    connection.close();
    status = await shutdown(child, closed);
  }
  // A permission request can see stop.request and cancel before the
  // worker's control timer fires. A fast adapter may already have exited.
  if (signal.aborted || (job.stopRequest && existsSync(job.stopRequest))) return { stopped: true, exitCode: null };
  if (error || status.code !== 0 || status.reason) {
    return { exitCode: status.code, problem: permissions.problem() || acpFailure(job.engine, error, stderr, phase) };
  }
  return { exitCode: status.code, ...events.report(), permissionProblem: permissions.problem() };
}
