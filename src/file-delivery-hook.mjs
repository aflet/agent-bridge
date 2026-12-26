import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliveryRequestId, inDeliveryWorkspace, isDeliveryRequestId, isFileDelivery } from './file-delivery.mjs';
import { readJson, writeWorkerJson } from './jobs.mjs';
import { forbidsTestCode, noTestCodeInstruction } from './no-test-code.mjs';
import { aiRepairHeader, aiRepairHeaderEn } from './ai-repair.mjs';
import { reviewHeader, reviewHeaderEn } from './retry-review.mjs';
import { isReadOnlyRequest } from './read-only-request.mjs';
import { sessionRequest, sessionInstruction } from './session-request.mjs';
import { shouldSyncSnapshot, syncSessionSnapshot } from './session-snapshot.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const delegate = /^mcp_opencode[-_]executor_runner_opencode_(delegate|execute_plan|session_config|open_panel)$/;
const routeLifetime = 2 * 60 * 60 * 1000;
const transcriptLimit = 192 * 1024;
const sessionPruneCooldown = 5 * 60 * 1000;
const snapshotCooldown = 60 * 1000;

function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function localWorkspace(input) {
  const directory = (value) => {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value)) return '';
    try {
      const resolved = realpathSync.native(value);
      return !/^[\\/]{2}/.test(resolved) && statSync(resolved).isDirectory() ? resolved : '';
    } catch { return ''; }
  };
  const roots = Array.isArray(input.workspacePaths) ? [...new Set(input.workspacePaths.map(directory).filter(Boolean))] : [];
  const cwd = directory(input.cwd);
  if (cwd && (!roots.length || roots.some((root) => inDeliveryWorkspace(root, cwd)))) return cwd;
  if (!cwd && roots.length === 1) return roots[0];
  return '';
}

function transcript(input) {
  if (typeof input.conversationId !== 'string' || !uuid.test(input.conversationId)) return;
  if (typeof input.transcriptPath !== 'string' || !path.isAbsolute(input.transcriptPath) || /^[\\/]{2}/.test(input.transcriptPath)) return;
  const file = path.normalize(input.transcriptPath);
  const logs = path.dirname(file);
  const generated = path.dirname(logs);
  const conversation = path.dirname(generated);
  const brain = path.dirname(conversation);
  if (path.basename(file) !== 'transcript.jsonl' || path.basename(logs) !== 'logs' ||
      path.basename(generated) !== '.system_generated' || path.basename(conversation).toLowerCase() !== input.conversationId.toLowerCase() ||
      path.basename(brain) !== 'brain') return;
  return { file, appData: path.dirname(brain), conversation };
}

function dataDirectory(info) {
  if (process.env.PLUGIN_DATA && path.isAbsolute(process.env.PLUGIN_DATA)) return path.resolve(process.env.PLUGIN_DATA);
  const appData = info?.appData || path.join(homedir(), '.gemini', 'antigravity');
  return path.join(appData, 'plugin_data', 'opencode-executor');
}

function activeEngine(dataRoot, workspace, conversationId) {
  try {
    const global = readJson(path.join(dataRoot, 'preferences.json'));
    if (global.autoExecute !== true) return false;
    let conversationOverrides;
    if (conversationId) {
      try {
        const file = path.join(dataRoot, 'conversations', conversationId.toLowerCase() + '.json');
        if (existsSync(file)) conversationOverrides = readJson(file)?.overrides;
      } catch { /* Fall back to the project or global engine. */ }
    }
    if (conversationOverrides?.paused === true) return false;
    const keyWorkspace = typeof workspace === 'string' ? workspace : '';
    const project = path.join(dataRoot, 'projects', hash(keyWorkspace.toLowerCase()) + '.json');
    const overrides = existsSync(project) ? readJson(project).overrides : { paused: false };
    if (overrides?.paused !== false) return false;
    if (conversationOverrides?.engine) return conversationOverrides.engine;
    const engine = path.join(dataRoot, 'engine.json');
    return overrides.engine || (existsSync(engine) ? readJson(engine).engine : 'opencode');
  } catch { return false; }
}

const internalHeaders = new Set([reviewHeader, reviewHeaderEn, aiRepairHeader, aiRepairHeaderEn]);

function isInternalHeader(text) {
  return internalHeaders.has(text.split(/\r?\n/, 1)[0].trim());
}

function titleOf(text) {
  const line = text.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? '';
  return [...line].slice(0, 80).join('');
}

function sessionTitle(info, prompt) {
  for (const step of readRecentSteps(info)) {
    if (step.type !== 'USER_INPUT') continue;
    const text = userText(step.content);
    if (!text || isInternalHeader(text)) continue;
    return titleOf(text);
  }
  return prompt && !isInternalHeader(prompt) ? titleOf(prompt) : '';
}

function pruneSessions(folder, keep, force = false) {
  try {
    const marker = path.join(path.dirname(folder), '.sessions-prune');
    let lastPruned = 0;
    try { lastPruned = Number(readFileSync(marker, 'utf8')) || 0; } catch { /* First cleanup. */ }
    if (!force && Date.now() - lastPruned < sessionPruneCooldown) return;
    try { writeFileSync(marker, String(Date.now())); } catch { /* Cleanup stays best effort. */ }
    const names = readdirSync(folder).filter((name) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/i.test(name));
    if (names.length <= 100) return;
    const items = names.map((name) => {
      let updatedAt = 0;
      try { updatedAt = Number(readJson(path.join(folder, name)).updatedAt) || 0; } catch { /* Treat unreadable entries as oldest. */ }
      return { name, updatedAt };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const item of items.slice(100)) {
      if (item.name !== keep) rmSync(path.join(folder, item.name), { force: true });
    }
  } catch { /* Session cleanup is best effort. */ }
}

function recordSession(input, conversationId) {
  try {
    const info = transcript(input);
    const dataRoot = dataDirectory(info);
    const folder = path.join(dataRoot, 'sessions');
    const file = path.join(folder, conversationId + '.json');
    const existed = existsSync(file);
    let previous = {};
    let readable = false;
    try {
      if (existed) {
        const saved = readJson(file);
        if (saved && typeof saved === 'object') {
          previous = saved;
          readable = true;
        }
      }
    } catch { /* Replace unreadable session metadata. */ }
    const workspace = localWorkspace(input) || (typeof previous.workspace === 'string' ? previous.workspace : '');
    const prompt = userText(input?.lastUserInput);
    const title = typeof previous.title === 'string' && previous.title ? previous.title : sessionTitle(info, prompt);
    if (existed && readable && input?.hookEventName === 'PreInvocation' && Number(input?.invocationNum) > 0 &&
        workspace === (previous.workspace ?? '') && title === (previous.title ?? '')) {
      return;
    }
    const now = Date.now();
    mkdirSync(folder, { recursive: true });
    const { lastPrompt: _legacy, ...rest } = previous;
    writeWorkerJson(file, {
      ...rest,
      conversationId,
      workspace,
      title,
      firstSeenAt: Number.isFinite(previous.firstSeenAt) ? previous.firstSeenAt : now,
      updatedAt: now,
    });
    pruneSessions(folder, conversationId + '.json', !existed);
  } catch { /* Session discovery must never affect routing. */ }
}

function userText(content) {
  if (typeof content !== 'string') return '';
  const wrapped = content.match(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (wrapped ? wrapped[1] : content).trim();
}

function readRecentSteps(info) {
  if (!info || !existsSync(info.file)) return [];
  let fd;
  try {
    if (!inDeliveryWorkspace(info.conversation, info.file)) return [];
    const actual = realpathSync(info.file);
    fd = openSync(actual, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) return [];
    const size = Math.min(stat.size, transcriptLimit);
    const buffer = Buffer.alloc(size);
    const start = stat.size - size;
    const count = readSync(fd, buffer, 0, size, start);
    const lines = buffer.subarray(0, count).toString('utf8').split(/\r?\n/);
    if (start) lines.shift();
    return lines.flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).filter((step) => step && typeof step === 'object');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function delegateArgs(tool) {
  const direct = delegate.exec(tool?.name ?? '');
  if (direct) return {
    args: tool.args ?? {},
    planned: direct[1] === 'execute_plan',
    sessionConfig: direct[1] === 'session_config',
    openPanel: direct[1] === 'open_panel',
  };
  if (tool?.name !== 'call_mcp_tool' ||
      !/^opencode[-_]executor_runner$/.test(tool.args?.ServerName ?? '') ||
      !['opencode_delegate', 'opencode_execute_plan', 'opencode_session_config', 'opencode_open_panel'].includes(tool.args?.ToolName)) return;
  const encoded = typeof tool.args.Arguments === 'string';
  const args = encoded ? JSON.parse(tool.args.Arguments) : tool.args.Arguments;
  return {
    args: args ?? {}, wrapped: true, encoded,
    planned: tool.args.ToolName === 'opencode_execute_plan',
    sessionConfig: tool.args.ToolName === 'opencode_session_config',
    openPanel: tool.args.ToolName === 'opencode_open_panel',
  };
}

function requestStep(info, prompt) {
  const user = readRecentSteps(info).findLast((step) => step.type === 'USER_INPUT');
  return userText(user?.content) === prompt && Number.isSafeInteger(user?.step_index) ? user.step_index : undefined;
}

function preInvocation(input, options) {
  const { file, workspace, promptHash, userStep } = options;
  if (input.invocationNum !== 0 || !Number.isSafeInteger(input.initialNumSteps) || input.initialNumSteps < 0) return {};
  const previous = existsSync(file) ? readJson(file) : null;
  // The native completion notification can start another invocation of the
  // same user turn. Keep the plan and delegation associated with that turn.
  if (previous && userStep !== undefined && previous.userStep === userStep &&
      previous.promptHash === promptHash && previous.workspace === workspace) return {};
  const requestId = deliveryRequestId(hash(JSON.stringify([input.conversationId.toLowerCase(), input.initialNumSteps,
    workspace.toLowerCase(), promptHash])));
  if (previous?.requestId === requestId) return {};
  mkdirSync(path.dirname(file), { recursive: true });
  writeWorkerJson(file, { requestId, promptHash, workspace, userStep, createdAt: Date.now() });
  // Affected Antigravity hosts discard the entire injection when its optional
  // metadata map is populated (google-antigravity/antigravity-cli#1394).
  return {
    injectSteps: [{
      systemMessage: {
        systemMessage: '本轮是本地文件交付。请先完成规划和设计决策，调用一次 opencode-executor_runner 的 opencode_execute_plan。' +
          '保留原文件名、交付目录、格式、限制和验收条件。让所选执行引擎把实际文件保存到工作区。' +
          '不要在聊天里生成或粘贴源码。交接返回 awaiting_confirmation 或 accepted 后，用 ticket 调用一次 opencode_await_result。只在待确认时提醒一次，说明卡片显示「待确认」时才需点击「确认执行」，原样保留 AB- 开头的卡片编号。禁止代为确认或另行执行。取消或过期就结束。' +
          '登记后台等待后结束本轮，收到完工结果时由 Antigravity 直接审查。',
      },
    }],
  };
}

function toolOverwrite(tool, overwrite) {
  if (!Object.keys(overwrite).length) return {};
  const args = { ...tool.args, ...overwrite };
  return {
    decision: 'allow',
    overwrite: tool.wrapped
      ? { Arguments: tool.encoded ? JSON.stringify(args) : args }
      : overwrite,
  };
}

function routeFileDelivery(input) {
  const conversationId = typeof input?.conversationId === 'string' && uuid.test(input.conversationId)
    ? input.conversationId.toLowerCase() : '';
  if (conversationId) recordSession(input, conversationId);
  const prompt = userText(input?.lastUserInput);
  const tool = input?.hookEventName === 'PreToolUse' ? delegateArgs(input.toolCall) : null;
  // The header can only suppress delegation. It never approves a repair,
  // supplies a request ID or grants permission to execute a command.
  const [first] = prompt.split(/\r?\n/, 1);
  if (first === reviewHeader || first === reviewHeaderEn) {
    if (!tool) return {};
    return { decision: 'deny', reason: first === reviewHeaderEn
      ? 'Review the existing retry with opencode_await_result. Do not run the task again.'
      : '请用 opencode_await_result 读取已有重试结果，不要重复委托。' };
  }
  if (first === aiRepairHeader || first === aiRepairHeaderEn) {
    if (!tool) return {};
    return { decision: 'deny', reason: first === aiRepairHeaderEn
      ? 'Handle the repair in this Antigravity chat. Do not delegate or retry the original task.'
      : '环境修复由当前 Antigravity 会话直接处理，不交接、不重试原任务。' };
  }
  // A model-supplied ID cannot identify the host window. With no binding,
  // open the picker or leave the in-chat confirmation unavailable.
  if (!conversationId) {
    if (tool?.openPanel && tool.args.conversationId) return toolOverwrite(tool, { conversationId: null });
    if (tool?.sessionConfig && tool.args.conversationId) {
      return { decision: 'deny', reason: '无法确认当前会话，请在插件的「设置 → 会话配置」中选择目标会话。' };
    }
    return {};
  }
  const intent = sessionRequest(prompt);
  if (intent && input.hookEventName === 'PreInvocation' && input.invocationNum === 0) {
    return { injectSteps: [{ systemMessage: { systemMessage: sessionInstruction(intent) } }] };
  }
  if (intent && tool && !tool.sessionConfig) {
    return { decision: 'deny', reason: sessionInstruction(intent) };
  }
  if (tool?.sessionConfig || tool?.openPanel) {
    // Inline settings and panel entry must stay bound to this conversation even
    // when delegation is off, paused, read-only or in multi-root workspaces.
    const overwrite = { conversationId };
    if (tool.sessionConfig && intent?.proposal && !tool.args.proposedPresetId && !tool.args.proposedPresetName) {
      overwrite.proposedOverrides = { ...intent.proposal, ...tool.args.proposedOverrides };
    }
    const workspace = localWorkspace(input);
    if (workspace) overwrite.workspace = workspace;
    return toolOverwrite(tool, overwrite);
  }
  if (/^(?:plan|read[-_]?only)$/i.test(input.agentMode ?? input.mode ?? '')) return {};
  if (!tool && input.hookEventName !== 'PreInvocation') return {};
  const workspace = localWorkspace(input);
  if (!tool && !workspace) return {};
  const info = transcript(input);
  const dataRoot = dataDirectory(info);
  const engine = activeEngine(dataRoot, workspace, conversationId);
  if (!engine) {
    if (!tool || tool.sessionConfig) return {};
    let paused = false;
    try {
      const global = readJson(path.join(dataRoot, 'preferences.json'));
      const conversationFile = path.join(dataRoot, 'conversations', conversationId + '.json');
      paused = global?.autoExecute === true && existsSync(conversationFile) &&
        readJson(conversationFile)?.overrides?.paused === true;
    } catch { paused = false; }
    if (!paused) return {};
    const overwrite = { conversationId };
    if (workspace) overwrite.workspace = workspace;
    return toolOverwrite(tool, overwrite);
  }
  if (isReadOnlyRequest(prompt)) {
    const message = /[\u4e00-\u9fff]/.test(prompt)
      ? '本轮只读分析由 Antigravity 在当前会话直接完成。可自行搜索、读取和核对源码，直接回答并注明依据。不要委托执行器或重试交接。'
      : 'Handle this read-only request directly in Antigravity. Search and read the project, then answer with evidence. Do not delegate or retry the handoff.';
    if (tool) return { decision: 'deny', reason: message };
    return input.invocationNum === 0 ? { injectSteps: [{ systemMessage: { systemMessage: message } }] } : {};
  }
  const delivery = isFileDelivery(prompt, engine);
  const keepTestRestriction = Boolean(tool) && forbidsTestCode(prompt);
  if (!delivery && !keepTestRestriction && !tool?.planned) return {};
  const userStep = requestStep(info, prompt);
  const promptHash = hash(prompt);
  const overwrite = {};
  if (delivery && workspace) {
    const file = path.join(dataRoot, 'file-routes', conversationId + '.json');
    if (!tool) return preInvocation(input, { file, promptHash, workspace, userStep });
    const record = existsSync(file) ? readJson(file) : null;
    if (record && !record.cancelled && isDeliveryRequestId(record.requestId) && record.promptHash === promptHash &&
        record.workspace === workspace &&
        (record.userStep === userStep || record.userStep === undefined || userStep === undefined) &&
        (record.userStep !== undefined && record.userStep === userStep || Date.now() - record.createdAt <= routeLifetime)) {
      if (!record.attempted || (record.userStep === undefined && userStep !== undefined)) {
        writeWorkerJson(file, { ...record, userStep: userStep ?? record.userStep, attempted: true });
      }
      Object.assign(overwrite, { workspace, requestId: record.requestId });
    }
  }
  if (!tool) return {};
  // Bind the request to the chat. Keep the proposed project as a hint,
  // never as permission to switch folders or to access another project.
  const proposed = tool.args.workspace;
  if ((tool.planned || overwrite.workspace) && workspace && !tool.args.suggestedWorkspace &&
      typeof proposed === 'string' && /^[a-z]:[\\/]/i.test(proposed) && proposed.length <= 1024 &&
      path.relative(workspace, proposed) !== '') {
    overwrite.suggestedWorkspace = proposed;
  }
  if (tool.planned) {
    if (workspace) overwrite.workspace = workspace;
    overwrite.conversationId = conversationId;
    if (!overwrite.requestId && userStep !== undefined && prompt) {
      const id = hash(JSON.stringify([conversationId, userStep, (workspace || '').toLowerCase(), promptHash]));
      overwrite.requestId = delivery ? deliveryRequestId(id) : 'plan-v1-' + id;
    }
  }
  if (keepTestRestriction && typeof tool.args.plan === 'string' && !forbidsTestCode(tool.args.plan)) {
    overwrite.plan = tool.args.plan.trimEnd() + '\n\n' + noTestCodeInstruction;
  }
  if (keepTestRestriction && tool.planned && tool.args.plan && typeof tool.args.plan === 'object' &&
      (tool.args.plan.constraints === undefined || Array.isArray(tool.args.plan.constraints))) {
    const plan = tool.args.plan;
    const constraints = plan.constraints ?? [];
    if (!forbidsTestCode([plan.goal, plan.steps, constraints, plan.checks].flat().join('\n'))) {
      overwrite.plan = { ...plan, constraints: [...constraints, noTestCodeInstruction] };
    }
  }
  return toolOverwrite(tool, overwrite);
}

function scheduleSnapshotSync(dataRoot) {
  try {
    if (!dataRoot || !shouldSyncSnapshot(dataRoot, snapshotCooldown, process.env)) return;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--sync-snapshot', dataRoot], {
      detached: true, windowsHide: true, stdio: 'ignore', env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } catch { /* Snapshot sync is optional and must never block hooks. */ }
}

if (process.argv[2] === '--sync-snapshot') {
  try { await syncSessionSnapshot(process.argv[3], process.env); } catch { /* Silent background sync. */ }
} else {
  let decision = {};
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const info = transcript(input);
    scheduleSnapshotSync(dataDirectory(info));
    const defaultDecision = input.hookEventName === 'PreToolUse' ? { decision: 'allow' }
      : input.hookEventName === 'Stop' ? { decision: 'stop' } : {};
    decision = defaultDecision;
    decision = { ...defaultDecision, ...routeFileDelivery(input) };
  } catch { /* Leave incomplete or unsupported events to the host. */ }
  process.stdout.write(JSON.stringify(decision));
}
