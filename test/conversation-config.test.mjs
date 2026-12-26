import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { plugin, packaged, read, scenario, ticket } from './helpers.mjs';
import { reviewRequest } from '../src/retry-review.mjs';
import { readSessionSnapshot, shouldSyncSnapshot, snapshotFile, syncSessionSnapshot } from '../src/session-snapshot.mjs';
import { checkPresetAvailability, maxPresets, presetStore, presetToConversationOverrides, presetToGlobalChanges } from '../src/presets.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const hook = path.join(plugin, packaged ? 'bundle' : 'src', 'file-delivery-hook.mjs');
const eager = 'mcp_opencode-executor_runner_opencode_delegate';
const inherit = { paused: false, model: null, outputDirectory: null };

function hookSession(s, options = {}) {
  const conversationId = options.conversationId ?? randomUUID();
  const work = options.workspace === undefined ? s.workspace : options.workspace;
  const transcriptPath = path.join(s.data, 'host', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  async function event(hookEventName, details = {}, lastUserInput = options.lastUserInput ?? '') {
    const payload = {
      conversationId, cwd: work, workspacePaths: work ? [work] : [], transcriptPath,
      lastUserInput, hookEventName, ...details,
    };
    const result = await new Promise((resolve, reject) => {
      const proc = execFile(process.execPath, [hook], {
        cwd: plugin, env: { ...process.env, ...s.env }, windowsHide: true, timeout: 15_000,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      proc.stdin.on('error', reject);
      proc.stdin.end(JSON.stringify(payload));
    });
    return JSON.parse(result);
  }
  function log(steps) {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, steps.map((step, index) => JSON.stringify({
      step_index: index, status: 'DONE', ...step,
    })).join('\n') + '\n');
  }
  return { conversationId, event, log };
}

function writeConversation(s, conversationId, overrides, extra = {}) {
  const folder = path.join(s.data, 'conversations');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, conversationId.toLowerCase() + '.json'),
    JSON.stringify({ conversationId: conversationId.toLowerCase(), overrides, ...extra }));
}

function projectFile(s, workspace) {
  const key = createHash('sha256').update(fs.realpathSync(workspace).toLowerCase()).digest('hex');
  return path.join(s.data, 'projects', key + '.json');
}

function choose(prompt) {
  // "交给 Claude Code 生成一个文件。" is delivered only when Claude Code is active.
  return '交给 Claude Code 生成一个文件。';
}

async function panel(client, name, args = {}) {
  const response = await client.call(name, { panel: client.panel, ...args });
  assert.ok(!response.isError, response.content[0].text);
  return response.structuredContent;
}

async function engines(t) {
  const s = scenario(t);
  const cli = path.join(s.env.PATH.split(path.delimiter)[0], 'dsh.cmd');
  const script = fileURLToPath(new URL('./fixtures/harness.cjs', import.meta.url));
  fs.writeFileSync(cli, '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  return s;
}

test('PreInvocation 和 PreToolUse 在关闭、只读与暂停时仍记录会话标题并保留最近 100 条', windows, async (t) => {
  const s = scenario(t);
  const longPrompt = '把项目配置整理成清单并交付到工作区：' + '很长的标题内容'.repeat(20);
  const chat = hookSession(s);
  chat.log([
    { type: 'USER_INPUT', content: reviewRequest(randomUUID(), false) },
    { type: 'USER_INPUT', content: '<USER_REQUEST>\n' + longPrompt + '\n</USER_REQUEST>' },
  ]);
  assert.deepEqual(await chat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 2 }, longPrompt), {});
  const file = path.join(s.data, 'sessions', chat.conversationId.toLowerCase() + '.json');
  const first = read(file);
  assert.equal(first.conversationId, chat.conversationId.toLowerCase());
  assert.equal(first.workspace, fs.realpathSync(s.workspace));
  assert.equal(first.title, [...longPrompt].slice(0, 80).join(''));
  assert.equal([...first.title].length, 80);
  assert.equal(Object.hasOwn(first, 'lastPrompt'), false);
  assert.ok(Number.isFinite(first.firstSeenAt) && first.updatedAt >= first.firstSeenAt);

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(await chat.event('PreInvocation', { invocationNum: 1, initialNumSteps: 1 }, longPrompt), {});
  assert.equal(read(file).updatedAt, first.updatedAt);

  const readonly = '看一下这个文件的 IO 使用情况';
  assert.equal((await chat.event('PreToolUse', { toolCall: { name: 'read_file' } }, readonly)).decision, 'allow');
  const updated = read(file);
  assert.equal(updated.title, first.title);
  assert.equal(Object.hasOwn(updated, 'lastPrompt'), false);
  assert.equal(updated.firstSeenAt, first.firstSeenAt);
  assert.ok(updated.updatedAt >= first.updatedAt);

  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":true}');
  const readonlyChat = hookSession(s, { lastUserInput: readonly });
  const reminder = await readonlyChat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 1 }, readonly);
  assert.match(reminder.injectSteps[0].systemMessage.systemMessage, /只读分析/);
  assert.equal(Object.hasOwn(read(path.join(s.data, 'sessions', readonlyChat.conversationId.toLowerCase() + '.json')), 'lastPrompt'), false);

  const workspace = fs.realpathSync(s.workspace);
  fs.mkdirSync(path.dirname(projectFile(s, s.workspace)), { recursive: true });
  fs.writeFileSync(projectFile(s, s.workspace), JSON.stringify({ workspace, overrides: { ...inherit, paused: true } }));
  const pausedChat = hookSession(s, { lastUserInput: '生成文件 demo.txt' });
  assert.deepEqual(await pausedChat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 1 }, '生成文件 demo.txt'), {});
  assert.ok(fs.existsSync(path.join(s.data, 'sessions', pausedChat.conversationId.toLowerCase() + '.json')));

  const cleanup = scenario(t);
  const folder = path.join(cleanup.data, 'sessions');
  fs.mkdirSync(folder, { recursive: true });
  const oldest = randomUUID();
  for (let index = 0; index < 103; index++) {
    const id = index === 0 ? oldest : randomUUID();
    fs.writeFileSync(path.join(folder, id + '.json'), JSON.stringify({
      conversationId: id, workspace: cleanup.workspace, title: '旧会话', lastPrompt: '',
      firstSeenAt: index + 1, updatedAt: index + 1,
    }));
  }
  const cleanChat = hookSession(cleanup, { lastUserInput: '新会话' });
  await cleanChat.event('PreToolUse', { toolCall: { name: 'read_file' } }, '新会话');
  const names = fs.readdirSync(folder);
  assert.equal(names.length, 100);
  assert.equal(fs.existsSync(path.join(folder, oldest + '.json')), false);
  assert.ok(fs.existsSync(path.join(folder, cleanChat.conversationId.toLowerCase() + '.json')));
});

test('activeEngine 依次采用会话、项目、全局引擎并服从开关与暂停', windows, async (t) => {
  const s = scenario(t);
  const workspace = fs.realpathSync(s.workspace);
  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":true}');
  fs.writeFileSync(path.join(s.data, 'engine.json'), JSON.stringify({ engine: 'dsh' }));
  fs.mkdirSync(path.dirname(projectFile(s, s.workspace)), { recursive: true });
  fs.writeFileSync(projectFile(s, s.workspace), JSON.stringify({
    workspace, overrides: { ...inherit, engine: 'claude' },
  }));
  const prompt = choose();
  async function delivered(conversationId) {
    const chat = hookSession(s, { conversationId, lastUserInput: prompt });
    chat.log([{ type: 'USER_INPUT', content: prompt }]);
    await chat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 1 }, prompt);
    const result = await chat.event('PreToolUse', { toolCall: { name: eager, args: { workspace, plan: '生成文件' } } }, prompt);
    return Boolean(result.overwrite?.requestId);
  }

  const conversation = randomUUID();
  writeConversation(s, conversation, { engine: 'dsh' });
  assert.equal(await delivered(conversation), false);
  writeConversation(s, conversation, { engine: null });
  assert.equal(await delivered(conversation), true);
  fs.rmSync(path.join(s.data, 'conversations', conversation.toLowerCase() + '.json'), { force: true });
  assert.equal(await delivered(randomUUID()), true);
  fs.writeFileSync(projectFile(s, s.workspace), JSON.stringify({
    workspace, overrides: { ...inherit, paused: false, engine: null },
  }));
  fs.writeFileSync(path.join(s.data, 'engine.json'), JSON.stringify({ engine: 'claude' }));
  assert.equal(await delivered(randomUUID()), true);
  fs.writeFileSync(path.join(s.data, 'engine.json'), JSON.stringify({ engine: 'dsh' }));
  assert.equal(await delivered(randomUUID()), false);
  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":false}');
  assert.equal(await delivered(conversation), false);
  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":true}');
  fs.writeFileSync(projectFile(s, s.workspace), JSON.stringify({
    workspace, overrides: { ...inherit, paused: true, engine: null },
  }));
  assert.equal(await delivered(conversation), false);
});

test('opencode_conversation 支持 CRUD、三级继承、部分合并、重置与会话列表', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await panel(a, 'switch', {
    enabled: true, engine: 'dsh', model: 'fake/global#high', dshEffort: 'low', dshTeam: true,
    claudeModel: 'sonnet', claudeEffort: 'low', opencodeMaxOutputTokens: 63000,
    dshMaxOutputTokens: 100000, claudeMaxOutputTokens: 90000,
  });
  await panel(a, 'project', {
    workspace: s.workspace, action: 'save',
    overrides: {
      ...inherit, engine: 'opencode', model: 'fake/project#max', dshModel: 'primary/flash',
      dshEffort: 'max', dshTeam: false, claudeModel: 'sonnet', claudeEffort: 'max',
      opencodeMaxOutputTokens: 42000, dshMaxOutputTokens: 71000, claudeMaxOutputTokens: 88000,
    },
  });
  const conversationId = randomUUID();
  const list = await panel(a, 'conversation', { action: 'list' });
  assert.deepEqual(list.conversations, []);
  const initial = await panel(a, 'conversation', { action: 'read', conversationId, workspace: s.workspace });
  assert.equal(initial.saved, false);
  assert.equal(initial.overrides.engine, null);
  assert.equal(initial.overrides.model, null);
  assert.equal(initial.inherited.engine, 'opencode');
  assert.equal(initial.inherited.model, 'fake/project#max');
  assert.equal(initial.effective.engine, 'opencode');
  assert.equal(initial.effective.model, 'fake/project#max');
  assert.equal(initial.effective.maxOutputTokens, 42000);

  const dsh = await panel(a, 'conversation', { action: 'save', conversationId, workspace: s.workspace, overrides: { engine: 'dsh' } });
  assert.equal(dsh.saved, true);
  assert.equal(dsh.overrides.engine, 'dsh');
  assert.equal(dsh.overrides.model, null);
  assert.equal(dsh.effective.engine, 'dsh');
  assert.equal(dsh.effective.model, '');
  assert.equal(dsh.effective.dshModel, 'primary/flash');
  assert.equal(dsh.effective.dshEffort, 'max');
  assert.equal(dsh.effective.dshTeam, false);
  assert.equal(dsh.effective.maxOutputTokens, 71000);

  const own = await panel(a, 'conversation', {
    action: 'save', conversationId,
    overrides: { engine: 'dsh', dshModel: 'secondary/model', dshEffort: 'high', dshTeam: true, dshMaxOutputTokens: 50000 },
  });
  assert.equal(own.effective.dshModel, 'secondary/model');
  assert.equal(own.effective.dshEffort, 'high');
  assert.equal(own.effective.dshTeam, true);
  assert.equal(own.effective.maxOutputTokens, 50000);

  const claude = await panel(a, 'conversation', {
    action: 'save', conversationId,
    overrides: { engine: 'claude', claudeModel: 'opus', claudeEffort: 'high' },
  });
  assert.equal(claude.overrides.dshModel, 'secondary/model');
  assert.equal(claude.effective.engine, 'claude');
  assert.equal(claude.effective.claudeModel, 'opus');
  assert.equal(claude.effective.claudeEffort, 'high');
  assert.equal(claude.effective.maxOutputTokens, 88000);

  const opencode = await panel(a, 'conversation', {
    action: 'save', conversationId,
    overrides: { engine: 'opencode', model: 'fake/conv#low', opencodeMaxOutputTokens: 33000 },
  });
  assert.equal(opencode.effective.model, 'fake/conv#low');
  assert.equal(opencode.effective.maxOutputTokens, 33000);

  const file = path.join(s.data, 'conversations', conversationId + '.json');
  fs.writeFileSync(file, JSON.stringify({
    conversationId, workspace: s.workspace, title: '旧标题', legacyField: '保留',
    overrides: { engine: 'dsh', dshModel: 'primary/flash', unknownOverride: '忽略' },
  }));
  const preserved = await panel(a, 'conversation', { action: 'save', conversationId, overrides: { dshEffort: 'low' } });
  assert.equal(preserved.title, '旧标题');
  assert.equal(preserved.overrides.engine, 'dsh');
  assert.equal(preserved.overrides.dshModel, 'primary/flash');
  assert.equal(preserved.overrides.dshEffort, 'low');
  const savedRecord = read(file);
  assert.equal(savedRecord.legacyField, '保留');
  assert.equal(savedRecord.overrides.dshEffort, 'low');

  const session = randomUUID();
  fs.mkdirSync(path.join(s.data, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(s.data, 'sessions', session + '.json'), JSON.stringify({
    conversationId: session, workspace: s.workspace, title: '较新的会话', updatedAt: Date.now() + 10_000,
  }));
  const jobConversation = randomUUID();
  const jobTicket = randomUUID();
  fs.mkdirSync(path.dirname(s.file(jobTicket, 'task.json')), { recursive: true });
  fs.writeFileSync(s.file(jobTicket, 'task.json'), JSON.stringify({
    workspace: s.workspace, plan: '任务里的会话', conversationId: jobConversation, createdAt: Date.now() + 20_000,
  }));
  const listed = await panel(a, 'conversation', { action: 'list' });
  assert.equal(listed.conversations[0].conversationId, jobConversation);
  assert.equal(listed.conversations[0].saved, false);
  assert.match(listed.conversations[0].title, /任务里的会话/);
  const savedEntry = listed.conversations.find((item) => item.conversationId === conversationId);
  assert.equal(savedEntry.saved, true);
  assert.equal(savedEntry.title, '旧标题');
  assert.ok(listed.conversations.findIndex((item) => item.conversationId === session) <
    listed.conversations.findIndex((item) => item.conversationId === conversationId));

  const reset = await panel(a, 'conversation', { action: 'reset', conversationId, workspace: s.workspace });
  assert.equal(reset.saved, false);
  assert.equal(reset.overrides.engine, null);
  assert.equal(reset.overrides.model, null);
  assert.equal(reset.effective.engine, 'opencode');
  assert.equal(reset.effective.model, 'fake/project#max');
  assert.equal(reset.effective.maxOutputTokens, 42000);
  assert.equal(fs.existsSync(file), false);

  assert.equal((await a.call('conversation', { panel: randomUUID(), action: 'list' })).isError, true);
  assert.equal((await a.call('conversation', {
    panel: a.panel, action: 'save', conversationId, overrides: { engine: 'custom' },
  })).isError, true);
  await a.settings({ enabled: false });
  const disabled = await panel(a, 'conversation', { action: 'read', conversationId, workspace: s.workspace });
  assert.equal(disabled.effective.enabled, false);
});

test('同工作区多个会话可分别使用不同引擎、模型和输出上限并同步会话元数据', windows, async (t) => {
  const s = await engines(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/global#high', opencodeMaxOutputTokens: 63000 });
  const workspace = s.workspace;
  const dshConversation = randomUUID();
  const opencodeB = randomUUID();
  const opencodeA = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId: dshConversation, workspace,
    overrides: { engine: 'dsh', dshEffort: 'high', dshTeam: false, dshMaxOutputTokens: 61000 },
  });
  await panel(a, 'conversation', {
    action: 'save', conversationId: opencodeB, workspace,
    overrides: { engine: 'opencode', model: 'fake/b#max', opencodeMaxOutputTokens: 50000 },
  });
  await panel(a, 'conversation', {
    action: 'save', conversationId: opencodeA, workspace,
    overrides: { engine: 'opencode', model: 'fake/a#max' },
  });
  async function dispatch(conversationId, goal) {
    const result = await a.call('execute_plan', {
      workspace, requestId: randomUUID(), conversationId,
      plan: { goal, steps: ['执行任务'] },
    });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent.ticket;
  }
  const first = await dispatch(dshConversation, 'Harness 会话任务');
  assert.equal((await a.until(first)).status, 'done');
  const dshTask = read(s.file(first, 'task.json'));
  assert.equal(dshTask.engine, 'dsh');
  assert.equal(dshTask.model, undefined);
  assert.equal(dshTask.dshEffort, 'high');
  assert.equal(dshTask.dshTeam, false);
  assert.equal(dshTask.maxOutputTokens, 61000);
  assert.equal(dshTask.conversationId, dshConversation);
  const session = read(path.join(s.data, 'sessions', dshConversation + '.json'));
  assert.equal(session.workspace, fs.realpathSync(workspace));
  assert.equal(session.title, 'Harness 会话任务');

  const second = await dispatch(opencodeB, 'OpenCode 模型 B');
  assert.equal((await a.until(second)).status, 'done');
  const taskB = read(s.file(second, 'task.json'));
  assert.equal(taskB.engine, 'opencode');
  assert.equal(taskB.model, 'fake/b#max');
  assert.equal(taskB.maxOutputTokens, 50000);

  const third = await dispatch(opencodeA, 'OpenCode 模型 A');
  assert.equal((await a.until(third)).status, 'done');
  const taskA = read(s.file(third, 'task.json'));
  assert.equal(taskA.engine, 'opencode');
  assert.equal(taskA.model, 'fake/a#max');
  assert.equal(taskA.maxOutputTokens, 63000);

  await panel(a, 'project', { workspace, action: 'save', overrides: { ...inherit, paused: true } });
  const paused = await a.call('conversation', { panel: a.panel, action: 'read', conversationId: opencodeA, workspace });
  assert.equal(paused.structuredContent.effective.enabled, false);
  const skipped = await a.call('execute_plan', {
    workspace, requestId: randomUUID(), conversationId: opencodeA, plan: { goal: '暂停时跳过', steps: ['执行'] },
  });
  assert.match(skipped.content[0].text, /暂停/);
});

test('切引擎重试读取会话覆盖并回落项目或全局，同引擎重试沿用原任务快照', windows, async (t) => {
  const s = await engines(t);
  const a = await s.start();
  await a.settings({
    enabled: true, engine: 'dsh', model: 'fake/global#high', dshEffort: 'low', dshTeam: true,
    opencodeMaxOutputTokens: 63000, dshMaxOutputTokens: 100000,
  });
  await panel(a, 'project', {
    workspace: s.workspace, action: 'save',
    overrides: {
      ...inherit, engine: 'dsh', model: 'fake/project#max', opencodeMaxOutputTokens: 42000,
      dshEffort: 'max', dshTeam: false, dshMaxOutputTokens: 71000,
    },
  });
  const conversation = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId: conversation, workspace: s.workspace,
    overrides: { engine: 'opencode', model: 'fake/conv#max', opencodeMaxOutputTokens: 55000, dshEffort: 'high' },
  });
  const fallbackConversation = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId: fallbackConversation, workspace: s.workspace,
    overrides: { dshEffort: 'high' },
  });
  function parentTask(conversationId, plan) {
    const parent = randomUUID();
    fs.mkdirSync(path.dirname(s.file(parent, 'task.json')), { recursive: true });
    fs.writeFileSync(s.file(parent, 'task.json'), JSON.stringify({
      workspace: s.workspace, plan, engine: 'dsh', maxOutputTokens: 11111,
      dshEffort: 'off', dshTeam: false, conversationId, createdAt: Date.now(),
      outputDirectory: path.join(s.workspace, 'opencode-output'),
    }));
    fs.writeFileSync(s.file(parent, 'result.json'), JSON.stringify({ status: 'startup_failed' }));
    return parent;
  }
  const sameParent = parentTask(conversation, '同引擎重试');
  const same = await a.call('job_retry', { ticket: sameParent });
  assert.ok(!same.isError, same.content[0].text);
  assert.equal((await a.until(same.structuredContent.ticket)).status, 'done');
  const sameTask = read(s.file(same.structuredContent.ticket, 'task.json'));
  assert.equal(sameTask.engine, 'dsh');
  assert.equal(sameTask.maxOutputTokens, 11111);
  assert.equal(sameTask.dshEffort, 'off');
  assert.equal(sameTask.dshTeam, false);
  assert.equal(sameTask.model, undefined);

  const switchParent = parentTask(conversation, '切换引擎重试');
  const switched = await a.call('job_retry', { ticket: switchParent, engine: 'opencode' });
  assert.ok(!switched.isError, switched.content[0].text);
  assert.equal((await a.until(switched.structuredContent.ticket)).status, 'done');
  const switchedTask = read(s.file(switched.structuredContent.ticket, 'task.json'));
  assert.equal(switchedTask.engine, 'opencode');
  assert.equal(switchedTask.model, 'fake/conv#max');
  assert.equal(switchedTask.maxOutputTokens, 55000);
  assert.equal(switchedTask.conversationId, conversation);
  const session = read(path.join(s.data, 'sessions', conversation + '.json'));
  assert.equal(session.workspace, fs.realpathSync(s.workspace));

  const fallbackParent = parentTask(fallbackConversation, '回落项目配置');
  const fallback = await a.call('job_retry', { ticket: fallbackParent, engine: 'opencode' });
  assert.ok(!fallback.isError, fallback.content[0].text);
  assert.equal((await a.until(fallback.structuredContent.ticket)).status, 'done');
  const fallbackTask = read(s.file(fallback.structuredContent.ticket, 'task.json'));
  assert.equal(fallbackTask.engine, 'opencode');
  assert.equal(fallbackTask.model, 'fake/project#max');
  assert.equal(fallbackTask.maxOutputTokens, 42000);
});

test('paused 会话覆盖拒绝交接与重试，并在 Hook activeEngine 中立即生效', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const conversation = randomUUID();
  const saved = await panel(a, 'conversation', {
    action: 'save', conversationId: conversation, workspace: s.workspace, overrides: { paused: true },
  });
  assert.equal(saved.overrides.paused, true);
  assert.equal(saved.effective.enabled, false);
  const skipped = await a.call('execute_plan', {
    workspace: s.workspace, requestId: randomUUID(), conversationId: conversation,
    plan: { goal: '暂停时跳过', steps: ['执行'] },
  });
  assert.equal(skipped.structuredContent.status, 'skipped');
  assert.match(skipped.structuredContent.message, /当前会话已暂停委托/);
  assert.deepEqual(s.jobs(), []);

  const parent = randomUUID();
  fs.mkdirSync(path.dirname(s.file(parent, 'task.json')), { recursive: true });
  fs.writeFileSync(s.file(parent, 'task.json'), JSON.stringify({
    workspace: s.workspace, plan: '暂停重试', engine: 'opencode', conversationId: conversation,
    createdAt: Date.now(), outputDirectory: path.join(s.workspace, 'opencode-output'),
  }));
  fs.writeFileSync(s.file(parent, 'result.json'), JSON.stringify({ status: 'startup_failed' }));
  const retry = await a.call('job_retry', { ticket: parent });
  assert.equal(retry.isError, true);
  assert.match(retry.content[0].text, /当前会话已暂停委托，请在会话配置中恢复后重试/);
  assert.equal(s.jobs().length, 1);

  const chat = hookSession(s, { conversationId: conversation });
  assert.deepEqual(await chat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 1 }, '生成文件'), {});
  assert.ok(fs.existsSync(path.join(s.data, 'sessions', conversation + '.json')));
  const blocked = await chat.event('PreToolUse', {
    toolCall: { name: eager, args: { workspace: s.workspace, plan: '生成文件 demo.txt' } },
  }, '生成文件 demo.txt');
  assert.equal(blocked.decision, 'allow');
  assert.equal(blocked.overwrite?.conversationId, conversation);
  assert.equal(blocked.overwrite?.requestId, undefined);

  await panel(a, 'conversation', {
    action: 'save', conversationId: conversation, workspace: s.workspace, overrides: { paused: false, engine: 'dsh' },
  });
  const normalized = await panel(a, 'conversation', {
    action: 'save', conversationId: conversation, workspace: s.workspace, overrides: { paused: false },
  });
  assert.equal(normalized.overrides.paused, null);
  assert.equal(normalized.overrides.engine, 'dsh');
  assert.equal(normalized.saved, true);
  const cleared = await panel(a, 'conversation', {
    action: 'reset', conversationId: conversation, workspace: s.workspace,
  });
  assert.equal(cleared.saved, false);
  assert.equal(cleared.overrides.paused, null);
  assert.equal(cleared.effective.enabled, true);
});

test('单会话暂停仍经 PreToolUse 注入 conversationId，服务端按暂停跳过交接', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const conversation = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId: conversation, workspace: s.workspace, overrides: { paused: true },
  });
  const workspace = fs.realpathSync(s.workspace);
  const other = fs.realpathSync(s.newWorkspace());
  const chat = hookSession(s, { conversationId: conversation, lastUserInput: '生成文件 demo.txt' });
  const plan = { goal: '暂停时跳过', steps: ['执行'] };
  assert.deepEqual(await chat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 1 }, '生成文件 demo.txt'), {});

  const direct = await chat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_execute_plan',
      args: { workspace, requestId: randomUUID(), plan } },
  }, '生成文件 demo.txt');
  assert.equal(direct.decision, 'allow');
  assert.equal(direct.overwrite?.conversationId, conversation);
  assert.equal(direct.overwrite?.workspace, workspace);
  assert.equal(Object.hasOwn(direct.overwrite ?? {}, 'requestId'), false);

  const wrappedRequestId = randomUUID();
  const wrapped = await chat.event('PreToolUse', {
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: 'opencode-executor_runner', ToolName: 'opencode_execute_plan',
      Arguments: JSON.stringify({ workspace, requestId: wrappedRequestId, plan }),
    } },
  }, '生成文件 demo.txt');
  assert.equal(wrapped.decision, 'allow');
  assert.deepEqual(Object.keys(wrapped.overwrite ?? {}), ['Arguments']);
  const wrappedArgs = JSON.parse(wrapped.overwrite.Arguments);
  assert.equal(wrappedArgs.conversationId, conversation);
  assert.equal(wrappedArgs.workspace, workspace);
  assert.equal(wrappedArgs.requestId, wrappedRequestId);

  const multiRootDetails = { cwd: '', workspacePaths: [workspace, other] };
  const multiDirect = await chat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_delegate',
      args: { workspace, requestId: randomUUID(), plan: '生成文件' } },
    ...multiRootDetails,
  }, '生成文件 demo.txt');
  assert.equal(multiDirect.overwrite?.conversationId, conversation);
  assert.equal(multiDirect.overwrite?.workspace, undefined);
  assert.equal(Object.hasOwn(multiDirect.overwrite ?? {}, 'requestId'), false);
  const multiWrapped = await chat.event('PreToolUse', {
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: 'opencode-executor_runner', ToolName: 'opencode_delegate', Arguments: '{}',
    } },
    ...multiRootDetails,
  }, '生成文件 demo.txt');
  const multiWrappedArgs = JSON.parse(multiWrapped.overwrite.Arguments);
  assert.equal(multiWrappedArgs.conversationId, conversation);
  assert.equal(Object.hasOwn(multiWrappedArgs, 'workspace'), false);
  assert.equal(Object.hasOwn(multiWrappedArgs, 'requestId'), false);

  const skipped = await a.call('execute_plan', {
    workspace, requestId: randomUUID(), plan, ...direct.overwrite,
  });
  assert.ok(!skipped.isError, skipped.content[0].text);
  assert.equal(skipped.structuredContent.status, 'skipped');
  assert.match(skipped.structuredContent.message, /当前会话已暂停委托/);
  assert.deepEqual(s.jobs(), []);

  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":false}');
  const off = await chat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_execute_plan',
      args: { workspace, requestId: randomUUID(), plan } },
  }, '生成文件 demo.txt');
  assert.equal(off.decision, 'allow');
  assert.equal(off.overwrite, undefined);
});

test('会话产物目录支持 null 继承、空串显式默认和非空覆盖', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, outputDirectory: 'global-out' });
  await panel(a, 'project', {
    workspace: s.workspace, action: 'save', overrides: { paused: false, model: null, outputDirectory: 'project-out' },
  });
  const conversationId = randomUUID();
  const inherit = await panel(a, 'conversation', {
    action: 'read', conversationId, workspace: s.workspace,
  });
  assert.equal(inherit.effective.outputDirectory, 'project-out');
  const explicitDefault = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, overrides: { outputDirectory: '' },
  });
  assert.equal(explicitDefault.overrides.outputDirectory, '');
  assert.equal(explicitDefault.effective.outputDirectory, '');
  assert.equal(explicitDefault.saved, true);
  const custom = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, overrides: { outputDirectory: '会话产物' },
  });
  assert.equal(custom.effective.outputDirectory, '会话产物');
  const inherited = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, overrides: { outputDirectory: null },
  });
  assert.equal(inherited.overrides.outputDirectory, null);
  assert.equal(inherited.effective.outputDirectory, 'project-out');
});

test('会话别名独立于 overrides 保存，不误触已配置，重置保留别名', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const conversationId = randomUUID();
  const onlyAlias = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, alias: '  别名会话  ',
  });
  assert.equal(onlyAlias.alias, '别名会话');
  assert.equal(onlyAlias.saved, false);
  const file = path.join(s.data, 'conversations', conversationId + '.json');
  assert.equal(fs.existsSync(file), true);
  assert.equal(read(file).alias, '别名会话');
  assert.equal(read(file).overrides, undefined);
  const list = await panel(a, 'conversation', { action: 'list' });
  const entry = list.conversations.find((item) => item.conversationId === conversationId);
  assert.equal(entry.saved, false);
  assert.equal(entry.alias, '别名会话');

  const withOverride = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, overrides: { engine: 'dsh' },
  });
  assert.equal(withOverride.saved, true);
  assert.equal(withOverride.alias, '别名会话');
  const reset = await panel(a, 'conversation', { action: 'reset', conversationId, workspace: s.workspace });
  assert.equal(reset.saved, false);
  assert.equal(reset.alias, '别名会话');
  assert.equal(fs.existsSync(file), true);
  assert.equal(read(file).overrides, undefined);
  const longAlias = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, alias: '名'.repeat(100),
  });
  assert.equal([...longAlias.alias].length, 80);
  const cleared = await panel(a, 'conversation', { action: 'save', conversationId, workspace: s.workspace, alias: '' });
  assert.equal(cleared.alias, '');
  assert.equal(fs.existsSync(file), false);
});

test('三引擎显式回归默认：OpenCode 空串、Harness 空串与 default、Claude 空串与 default', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({
    enabled: true, engine: 'opencode', model: 'fake/global#high', dshModel: 'magpie/auto/global',
    dshEffort: 'max', dshTeam: true, claudeModel: 'sonnet', claudeEffort: 'high',
    opencodeMaxOutputTokens: 128000, dshMaxOutputTokens: 128000, claudeMaxOutputTokens: 128000,
  });
  const conversationId = randomUUID();
  await panel(a, 'project', {
    workspace: s.workspace, action: 'save',
    overrides: { paused: false, model: 'fake/project#low', dshModel: 'magpie/auto/project', outputDirectory: null },
  });
  const projectInherited = await panel(a, 'conversation', {
    action: 'read', conversationId, workspace: s.workspace,
  });
  assert.equal(projectInherited.effective.model, 'fake/project#low');
  assert.equal(projectInherited.inherited.dshModel, 'magpie/auto/project');

  const dshDefault = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: 'dsh', dshModel: '', dshEffort: 'default', dshTeam: null },
  });
  assert.equal(dshDefault.overrides.dshModel, '');
  assert.equal(dshDefault.overrides.dshEffort, 'default');
  assert.equal(dshDefault.effective.dshModel, undefined);
  assert.equal(dshDefault.effective.dshEffort, undefined);
  assert.equal(dshDefault.effective.dshTeam, true);
  assert.equal(dshDefault.saved, true);

  const claudeDefault = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: 'claude', claudeModel: '', claudeEffort: 'default' },
  });
  assert.equal(claudeDefault.overrides.claudeModel, '');
  assert.equal(claudeDefault.overrides.claudeEffort, 'default');
  assert.equal(claudeDefault.effective.claudeModel, undefined);
  assert.equal(claudeDefault.effective.claudeEffort, undefined);

  const openDefault = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: 'opencode', model: '' },
  });
  assert.equal(openDefault.overrides.model, '');
  assert.equal(openDefault.effective.model, '');
  assert.equal(openDefault.inherited.model, 'fake/project#low');

  const backToProject = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: 'dsh', dshModel: null, dshEffort: null, dshTeam: null },
  });
  assert.equal(backToProject.effective.dshModel, 'magpie/auto/project');
  assert.equal(backToProject.effective.dshEffort, 'max');
  assert.equal(backToProject.effective.dshTeam, true);
});

test('隐藏非当前引擎残留可查询、列表摘要正确并可按 pruneHidden 清理', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/global#high' });
  const conversationId = randomUUID();
  const saved = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: 'dsh', dshModel: 'magpie/auto/flash', model: 'fake/conv#max', paused: true, outputDirectory: 'out' },
  });
  assert.equal(saved.overrides.dshModel, 'magpie/auto/flash');
  assert.equal(saved.overrides.model, 'fake/conv#max');
  assert.deepEqual(saved.hiddenOverrides, ['model']);
  assert.deepEqual(saved.overridesSummary, { engine: 'dsh', model: 'magpie/auto/flash', paused: true, outputDirectory: 'out' });
  const list = await panel(a, 'conversation', { action: 'list' });
  const entry = list.conversations.find((item) => item.conversationId === conversationId);
  assert.deepEqual(entry.hiddenOverrides, ['model']);
  assert.deepEqual(entry.overridesSummary, { engine: 'dsh', model: 'magpie/auto/flash', paused: true, outputDirectory: 'out' });
  assert.equal(entry.saved, true);

  const pruned = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, overrides: {}, pruneHidden: true,
  });
  assert.deepEqual(pruned.hiddenOverrides, []);
  assert.equal(pruned.overrides.model, null);
  assert.equal(pruned.overrides.dshModel, 'magpie/auto/flash');
  assert.equal(pruned.saved, true);

  const cleared = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: null, dshModel: null, paused: null, outputDirectory: null }, pruneHidden: true,
  });
  assert.equal(cleared.saved, false);
  assert.equal(fs.existsSync(path.join(s.data, 'conversations', conversationId + '.json')), false);
});

function mockServer(t, responder) {
  const requests = [];
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let json;
        try { json = body ? JSON.parse(body) : undefined; } catch { json = body; }
        requests.push({ method: req.method, url: req.url, headers: req.headers, body: json });
        responder(req, res, requests.length);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(done)));
      resolve({ address: '127.0.0.1:' + server.address().port, requests });
    });
  });
}

test('ConversationService 本地 HTTP Mock 快照同步、冷却与官方标题合并', windows, async (t) => {
  const s = scenario(t);
  const id1 = randomUUID();
  const id2 = randomUUID();
  const mock = await mockServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      conversations: [
        { conversationId: id1, annotations: { title: '官方标题一' }, archived: false, pinned: true,
          runState: 'idle', updateTime: '2026-01-02T03:04:05.000Z' },
        { id: id2, state: { summary: '摘要标题二' }, archived: true, updateTime: 1700000000000 },
      ],
    }));
  });
  const env = { ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'csrf-test' };
  assert.equal(shouldSyncSnapshot(s.data, 60_000, env), true);
  assert.equal(await syncSessionSnapshot(s.data, env, { cooldownMs: 60_000, timeoutMs: 2000 }), true);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].method, 'POST');
  assert.equal(mock.requests[0].url, '/product.v1.ConversationService/ListConversations');
  assert.equal(mock.requests[0].headers['connect-protocol-version'], '1');
  assert.equal(mock.requests[0].headers['x-antigravity-csrf-token'], 'csrf-test');
  assert.match(mock.requests[0].headers['content-type'], /application\/json/);
  assert.deepEqual(mock.requests[0].body, { pageSize: 100, includeArchived: true });
  const snapshot = readSessionSnapshot(s.data);
  assert.equal(snapshot.sessions[id1].title, '官方标题一');
  assert.equal(snapshot.sessions[id1].pinned, true);
  assert.equal(snapshot.sessions[id1].runState, 'idle');
  assert.ok(snapshot.sessions[id1].updatedAt > 0);
  assert.equal(snapshot.sessions[id2].title, '摘要标题二');
  assert.equal(snapshot.sessions[id2].archived, true);
  assert.equal(await syncSessionSnapshot(s.data, env, { cooldownMs: 60_000 }), false);
  assert.equal(mock.requests.length, 1);
  assert.equal(shouldSyncSnapshot(s.data, 60_000, env), false);

  const rawSnapshot = read(snapshotFile(s.data));
  rawSnapshot.updatedAt = Date.now() - 120_000;
  rawSnapshot.lastAttemptAt = Date.now() - 120_000;
  fs.writeFileSync(snapshotFile(s.data), JSON.stringify(rawSnapshot));
  assert.equal(shouldSyncSnapshot(s.data, 60_000, env), true);
  assert.equal(await syncSessionSnapshot(s.data, env, { cooldownMs: 60_000 }), true);
  assert.equal(mock.requests.length, 2);

  fs.mkdirSync(path.join(s.data, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(s.data, 'sessions', id1 + '.json'), JSON.stringify({
    conversationId: id1, workspace: s.workspace, title: '本地旧标题', updatedAt: 1,
  }));
  const a = await s.start();
  const listed = await panel(a, 'conversation', { action: 'list' });
  const entry1 = listed.conversations.find((item) => item.conversationId === id1);
  assert.equal(entry1.title, '官方标题一');
  assert.equal(entry1.pinned, true);
  assert.equal(entry1.runState, 'idle');
  assert.equal(entry1.archived, false);
  const entry2 = listed.conversations.find((item) => item.conversationId === id2);
  assert.equal(entry2.title, '摘要标题二');
  assert.equal(entry2.archived, true);
  const single = await panel(a, 'conversation', { action: 'read', conversationId: id1, workspace: s.workspace });
  assert.equal(single.title, '官方标题一');
  assert.equal(single.pinned, true);
  assert.equal(single.runState, 'idle');
  assert.ok(single.updateTime);

  const failing = scenario(t);
  const failMock = await mockServer(t, (req, res) => { res.writeHead(500); res.end('{}'); });
  const failEnv = { ANTIGRAVITY_LS_ADDRESS: failMock.address, ANTIGRAVITY_CSRF_TOKEN: 'csrf' };
  assert.equal(await syncSessionSnapshot(failing.data, failEnv, { cooldownMs: 60_000 }), false);
  assert.equal(shouldSyncSnapshot(failing.data, 60_000, failEnv), false);
  assert.equal(await syncSessionSnapshot(failing.data, failEnv, { cooldownMs: 60_000 }), false);
  assert.equal(failMock.requests.length, 1);
});

test('SessionStart 钩子非阻塞派生后台快照同步', windows, async (t) => {
  const s = scenario(t);
  const conversationId = randomUUID();
  const officialId = randomUUID();
  const mock = await mockServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ conversations: [
      { conversationId: officialId, annotations: { title: '后台同步标题' }, archived: false },
    ] }));
  });
  s.env.ANTIGRAVITY_LS_ADDRESS = mock.address;
  s.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-hook';
  const chat = hookSession(s, { conversationId });
  assert.deepEqual(await chat.event('SessionStart', {}), {});
  const deadline = Date.now() + 8000;
  let snapshot;
  while (Date.now() < deadline) {
    try {
      snapshot = readSessionSnapshot(s.data);
      if (snapshot.sessions[officialId]?.title === '后台同步标题') break;
    } catch { /* Wait for the background child. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(snapshot.sessions[officialId]?.title, '后台同步标题');
  assert.ok(mock.requests.some((item) => item.url === '/product.v1.ConversationService/ListConversations'));
});

test('SessionStart 缺少 transcriptPath 仍同步官方 annotations.archived 与 pinned 并支持清理残留', windows, async (t) => {
  const s = scenario(t);
  const officialId = randomUUID();
  const mock = await mockServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ conversations: [{
      id: officialId,
      annotations: { title: '归档置顶会话', archived: true, pinned: true },
      state: { summary: '摘要标题', runState: 'idle', updateTime: '2026-01-02T03:04:05.000Z' },
    }] }));
  });
  s.env.ANTIGRAVITY_LS_ADDRESS = mock.address;
  s.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-hook';
  const chat = hookSession(s, { conversationId: randomUUID() });
  assert.deepEqual(await chat.event('SessionStart', { transcriptPath: undefined }), {});
  const deadline = Date.now() + 8000;
  let snapshot;
  while (Date.now() < deadline) {
    snapshot = readSessionSnapshot(s.data);
    if (snapshot.sessions[officialId]?.archived === true) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(snapshot.sessions[officialId]?.title, '归档置顶会话');
  assert.equal(snapshot.sessions[officialId]?.archived, true);
  assert.equal(snapshot.sessions[officialId]?.pinned, true);
  assert.equal(snapshot.sessions[officialId]?.runState, 'idle');
  fs.mkdirSync(path.join(s.data, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(s.data, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(s.data, 'sessions', officialId + '.json'), JSON.stringify({
    conversationId: officialId, workspace: s.workspace, title: '本地残留',
  }));
  fs.writeFileSync(path.join(s.data, 'conversations', officialId + '.json'), JSON.stringify({
    conversationId: officialId, workspace: s.workspace, overrides: { engine: 'dsh' },
  }));
  const a = await s.start();
  const pruned = await panel(a, 'conversation', { action: 'prune_archived' });
  assert.equal(pruned.removed, 1);
  assert.deepEqual(pruned.conversationIds, [officialId]);
  assert.equal(fs.existsSync(path.join(s.data, 'sessions', officialId + '.json')), false);
  assert.equal(fs.existsSync(path.join(s.data, 'conversations', officialId + '.json')), false);
});

test('口头修改本会话优先打开确认卡，暂停和关闭模式下也只预填，不执行任务', windows, async (t) => {
  const s = scenario(t);
  const chat = hookSession(s);
  const file = path.join(s.data, 'conversations', chat.conversationId + '.json');
  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":false}');
  for (const [prompt, proposal] of [
    ['这个会话切到 Claude Opus', { engine: 'claude', claudeModel: 'opus' }],
    ['本会话先暂停委托', { paused: true }],
    ['试试用 Harness 看看效果', { engine: 'dsh' }],
    ['/bridge-session 恢复继承', { reset: true }],
  ]) {
    const start = await chat.event('PreInvocation', { invocationNum: 0 }, prompt);
    assert.match(start.injectSteps[0].systemMessage.systemMessage, /opencode_session_config/);
    const direct = await chat.event('PreToolUse', {
      toolCall: { name: 'mcp_opencode-executor_runner_opencode_session_config', args: {} },
    }, prompt);
    assert.deepEqual(direct.overwrite.proposedOverrides, proposal);
    assert.equal(direct.overwrite.conversationId, chat.conversationId);
    assert.equal(fs.existsSync(file), false);
  }
  const wrapped = await chat.event('PreToolUse', { toolCall: { name: 'call_mcp_tool', args: {
    ServerName: 'opencode-executor_runner', ToolName: 'opencode_session_config', Arguments: '{}',
  } } }, '本会话恢复委托');
  assert.deepEqual(JSON.parse(wrapped.overwrite.Arguments).proposedOverrides, { paused: null });
  const wrong = await chat.event('PreToolUse', { toolCall: { name: eager, args: {} } }, '这个会话切到 Claude Opus');
  assert.equal(wrong.decision, 'deny');
  for (const prompt of ['帮我出一个PDF的99乘法表', 'Claude Opus 和 Harness 有什么区别？',
    '这个会话用 Claude 帮我写代码', '这个会话切到 Claude Opus 会怎样？', '不要把本会话切到 Claude']) {
    assert.deepEqual(await chat.event('PreInvocation', { invocationNum: 0 }, prompt), {});
  }
});

test('多根目录工作区仍为 session_config 与 execute_plan 注入 conversationId，read-only/暂停/关闭不影响 session_config', windows, async (t) => {
  const s = scenario(t);
  const other = s.newWorkspace();
  const workspace = fs.realpathSync(s.workspace);
  const conversation = randomUUID();
  writeConversation(s, conversation, { paused: true });
  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":false}');
  const chat = hookSession(s, { conversationId: conversation });
  const details = { cwd: '', workspacePaths: [workspace, fs.realpathSync(other)], agentMode: 'read-only' };
  const direct = await chat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_session_config', args: { proposedOverrides: { paused: false } } },
    ...details,
  }, '只读分析一下');
  assert.equal(direct.decision, 'allow');
  assert.equal(direct.overwrite?.conversationId, conversation);
  assert.equal(direct.overwrite?.workspace, undefined);
  const wrapped = await chat.event('PreToolUse', {
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: 'opencode-executor_runner', ToolName: 'opencode_session_config', Arguments: '{}',
    } },
    ...details,
  }, '只读分析一下');
  assert.equal(wrapped.decision, 'allow');
  assert.equal(JSON.parse(wrapped.overwrite?.Arguments).conversationId, conversation);

  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":true}');
  const planChat = hookSession(s, { conversationId: randomUUID() });
  const planDetails = { cwd: '', workspacePaths: details.workspacePaths };
  const plan = await planChat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_execute_plan', args: { workspace, requestId: randomUUID(), plan: { goal: '目标', steps: ['步骤'] } } },
    ...planDetails,
  }, '生成文件 demo.txt');
  assert.equal(plan.decision, 'allow');
  assert.equal(plan.overwrite?.conversationId, planChat.conversationId);
  assert.equal(plan.overwrite?.workspace, undefined);
  const code = (await planChat.event('PreToolUse', {
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: 'opencode-executor_runner', ToolName: 'opencode_execute_plan',
      Arguments: JSON.stringify({ workspace, requestId: randomUUID(), plan: { goal: '目标', steps: ['步骤'] } }),
    } },
    ...planDetails,
  }, '生成文件 demo.txt'));
  const encodedArgs = JSON.parse(code.overwrite?.Arguments);
  assert.equal(encodedArgs.conversationId, planChat.conversationId);
});

test('opencode_session_config 严格只读并签发绑定会话的 sessionToken，越权与过期校验', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/a#high' });
  const conversationId = randomUUID();
  const saved = await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace,
    overrides: { engine: 'dsh', dshModel: 'magpie/auto/flash', model: 'fake/conv#max' },
  });
  assert.equal(saved.hiddenOverrides.length > 0, true);
  const file = path.join(s.data, 'conversations', conversationId + '.json');
  const beforeBytes = fs.readFileSync(file, 'utf8');
  const proposed = { engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', paused: true, alias: '建议别名' };
  const result = await a.call('session_config', {
    conversationId, workspace: s.workspace, proposedOverrides: proposed,
  });
  assert.equal(result.isError, undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), beforeBytes);
  const data = result.structuredContent;
  assert.equal(data.conversation.conversationId, conversationId);
  assert.equal(data.conversation.overrides.engine, 'dsh');
  assert.deepEqual(data.proposedOverrides, proposed);
  assert.equal(typeof data.sessionToken, 'string');
  assert.equal(data.pluginVersion, read(path.join(plugin, 'plugin.json')).version);
  assert.equal(result._meta.opencodeSessionConfig.conversationId, conversationId);
  assert.equal(result._meta.opencodeSessionConfig.sessionToken, data.sessionToken);

  const token = data.sessionToken;
  const readResult = await a.call('conversation', { sessionToken: token, action: 'read', conversationId, workspace: s.workspace });
  assert.equal(readResult.isError, undefined);
  assert.equal(readResult.structuredContent.conversationId, conversationId);
  const other = randomUUID();
  const crossed = await a.call('conversation', { sessionToken: token, action: 'read', conversationId: other, workspace: s.workspace });
  assert.equal(crossed.isError, true);
  assert.match(crossed.content[0].text, /其他会话/);
  const saveOther = await a.call('conversation', {
    sessionToken: token, action: 'save', conversationId: other, workspace: s.workspace, overrides: { engine: 'dsh' },
  });
  assert.equal(saveOther.isError, true);
  const listDenied = await a.call('conversation', { sessionToken: token, action: 'list' });
  assert.equal(listDenied.isError, true);
  const pruneDenied = await a.call('conversation', { sessionToken: token, action: 'prune_archived' });
  assert.equal(pruneDenied.isError, true);
  const wrongWorkspace = await a.call('conversation', {
    sessionToken: token, action: 'read', conversationId, workspace: other,
  });
  assert.equal(wrongWorkspace.isError, true);
  const invalid = await a.call('conversation', {
    sessionToken: randomUUID(), action: 'read', conversationId, workspace: s.workspace,
  });
  assert.equal(invalid.isError, true);

  const models = await a.call('list_models', { sessionToken: token, workspace: s.workspace });
  assert.equal(models.isError, undefined);
  assert.deepEqual(models.structuredContent.models, ['fake/a', 'fake/b']);
  const modelsWrongWorkspace = await a.call('list_models', { sessionToken: token, workspace: other });
  assert.equal(modelsWrongWorkspace.isError, true);
  const modelsInvalid = await a.call('list_models', { sessionToken: randomUUID(), workspace: s.workspace });
  assert.equal(modelsInvalid.isError, true);

  const applied = await a.call('conversation', {
    sessionToken: token, action: 'save', conversationId, workspace: s.workspace,
    overrides: proposed, alias: '确认别名', pruneHidden: true,
  });
  assert.equal(applied.isError, undefined);
  assert.equal(applied.structuredContent.overrides.engine, 'claude');
  assert.equal(applied.structuredContent.alias, '确认别名');
  assert.deepEqual(applied.structuredContent.hiddenOverrides, []);
  assert.equal(read(file).overrides.engine, 'claude');
  const reset = await a.call('conversation', {
    sessionToken: token, action: 'reset', conversationId, workspace: s.workspace,
  });
  assert.equal(reset.isError, undefined);
  assert.equal(reset.structuredContent.saved, false);
  assert.equal(reset.structuredContent.alias, '确认别名');
});

test('recentConversationJobs 增量缓存只扫描新增或变更的任务目录', windows, async (t) => {
  const s = scenario(t);
  const jobsFolder = path.join(s.data, 'jobs');
  fs.mkdirSync(jobsFolder, { recursive: true });
  const base = Date.now() - 200_000;
  const conversations = [];
  for (let index = 0; index < 120; index++) {
    const id = randomUUID();
    const ticketId = randomUUID();
    const dir = path.join(jobsFolder, ticketId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({
      workspace: s.workspace, plan: '批量任务 ' + index, conversationId: id, createdAt: base + index,
    }));
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ status: 'done', finishedAt: base + index + 1000 }));
    const stamp = new Date(base + index);
    fs.utimesSync(dir, stamp, stamp);
    conversations.push({ id, ticketId, dir });
  }
  const a = await s.start();
  const started = Date.now();
  const listed = await panel(a, 'conversation', { action: 'list' });
  const elapsed = Date.now() - started;
  const newest = conversations.at(-1);
  assert.ok(listed.conversations.some((item) => item.conversationId === newest.id));
  assert.ok(elapsed < 5000, 'list took ' + elapsed + 'ms');
  const repeat = await panel(a, 'conversation', { action: 'list' });
  assert.equal(repeat.conversations.length, listed.conversations.length);

  const changed = conversations[0];
  const newFinished = base + 999_000;
  fs.writeFileSync(path.join(changed.dir, 'result.json'), JSON.stringify({ status: 'done', finishedAt: newFinished }));
  const stamp = new Date(base + 999_500);
  fs.utimesSync(changed.dir, stamp, stamp);
  const updated = await panel(a, 'conversation', { action: 'list' });
  const changedEntry = updated.conversations.find((item) => item.conversationId === changed.id);
  assert.equal(changedEntry.updatedAt, newFinished);

  const extraId = randomUUID();
  const extraTicket = randomUUID();
  fs.mkdirSync(path.join(jobsFolder, extraTicket), { recursive: true });
  fs.writeFileSync(path.join(jobsFolder, extraTicket, 'task.json'), JSON.stringify({
    workspace: s.workspace, plan: '新增任务', conversationId: extraId, createdAt: base + 1_000_000,
  }));
  const next = await panel(a, 'conversation', { action: 'list' });
  assert.equal(next.conversations.find((item) => item.conversationId === extraId)?.title, '新增任务');
});

test('prune_archived 清理已归档会话的本地残留并保留其他会话', windows, async (t) => {
  const s = scenario(t);
  const archived1 = randomUUID();
  const archived2 = randomUUID();
  const active = randomUUID();
  fs.writeFileSync(snapshotFile(s.data), JSON.stringify({
    updatedAt: Date.now(), lastAttemptAt: Date.now(),
    sessions: {
      [archived1]: { title: '已归档一', archived: true },
      [archived2]: { title: '已归档二', archived: true },
      [active]: { title: '进行中', archived: false },
    },
  }));
  fs.mkdirSync(path.join(s.data, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(s.data, 'conversations'), { recursive: true });
  for (const id of [archived1, archived2, active]) {
    fs.writeFileSync(path.join(s.data, 'sessions', id + '.json'), JSON.stringify({
      conversationId: id, workspace: s.workspace, title: '会话 ' + id,
    }));
  }
  for (const id of [archived1, active]) {
    fs.writeFileSync(path.join(s.data, 'conversations', id + '.json'), JSON.stringify({
      conversationId: id, workspace: s.workspace, overrides: { engine: 'dsh' },
    }));
  }
  const a = await s.start();
  const pruned = await panel(a, 'conversation', { action: 'prune_archived' });
  assert.equal(pruned.removed, 2);
  assert.deepEqual(pruned.conversationIds.sort(), [archived1, archived2].sort());
  assert.equal(fs.existsSync(path.join(s.data, 'sessions', archived1 + '.json')), false);
  assert.equal(fs.existsSync(path.join(s.data, 'conversations', archived1 + '.json')), false);
  assert.equal(fs.existsSync(path.join(s.data, 'sessions', archived2 + '.json')), false);
  assert.equal(fs.existsSync(path.join(s.data, 'sessions', active + '.json')), true);
  assert.equal(fs.existsSync(path.join(s.data, 'conversations', active + '.json')), true);
  const listed = await panel(a, 'conversation', { action: 'list' });
  assert.equal(listed.conversations.find((item) => item.conversationId === archived1)?.saved, false);
  assert.equal(listed.conversations.find((item) => item.conversationId === active)?.saved, true);
});

test('presets.json 命名预设仓库支持 CRUD、上限、重名、损坏回落与粘性校验', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-presets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = presetStore(root);
  assert.equal(maxPresets, 5);
  assert.deepEqual(store.list(), []);
  assert.equal(store.get(randomUUID()), undefined);
  assert.equal(store.findByName('不存在'), undefined);

  const created = store.create({
    name: 'Claude 高推理', engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', maxOutputTokens: 64000,
  });
  assert.match(created.id, /^[a-f0-9-]{36}$/i);
  assert.equal(created.name, 'Claude 高推理');
  assert.equal(created.engine, 'claude');
  assert.equal(created.claudeModel, 'opus');
  assert.equal(created.claudeEffort, 'high');
  assert.equal(created.maxOutputTokens, 64000);
  assert.equal(Object.hasOwn(created, 'model'), false);
  assert.ok(Number.isFinite(created.updatedAt));
  assert.equal(store.get(created.id).name, 'Claude 高推理');
  assert.equal(store.findByName(' claude 高推理 ').id, created.id);
  assert.throws(() => store.create({ name: 'Claude 高推理', engine: 'opencode', model: 'fake/a' }), /同名/);
  assert.throws(() => store.create({ name: 'x'.repeat(41), engine: 'opencode', model: 'fake/a' }), /40/);
  assert.throws(() => store.create({ name: '', engine: 'opencode' }), /不能为空/);
  assert.throws(() => store.create({ name: '无效 Token', engine: 'opencode', model: 'fake/a', maxOutputTokens: 0 }), /Token/);
  assert.throws(() => store.create({ name: '无效引擎', engine: 'custom' }), /引擎/);

  const dsh = store.create({
    name: 'Harness 团队', engine: 'dsh', dshModel: 'magpie/auto/flash', dshEffort: 'high', dshTeam: true, maxOutputTokens: null,
  });
  assert.equal(dsh.dshModel, 'magpie/auto/flash');
  assert.equal(dsh.dshEffort, 'high');
  assert.equal(dsh.dshTeam, true);
  assert.equal(dsh.maxOutputTokens, null);
  const open = store.create({ name: 'OpenCode 极速', engine: 'opencode', model: 'fake/a#low', maxOutputTokens: 32000 });
  assert.equal(open.model, 'fake/a#low');
  assert.equal(store.list().length, 3);
  const fourth = store.create({ name: '预设四', engine: 'opencode', model: '' });
  const fifth = store.create({ name: '预设五', engine: 'dsh', dshModel: '', dshEffort: 'default', dshTeam: null });
  assert.equal(store.list().length, 5);
  assert.throws(() => store.create({ name: '预设六', engine: 'opencode', model: 'fake/a' }), /最多保存 5 套/);

  const renamed = store.update(dsh.id, { name: 'Harness 协作' });
  assert.equal(renamed.name, 'Harness 协作');
  assert.equal(renamed.id, dsh.id);
  assert.throws(() => store.update(fourth.id, { name: 'harness 协作' }), /同名/);
  const switched = store.update(open.id, { engine: 'claude', claudeModel: 'sonnet', claudeEffort: 'default' });
  assert.equal(switched.engine, 'claude');
  assert.equal(switched.claudeModel, 'sonnet');
  assert.equal(switched.claudeEffort, 'default');
  assert.equal(Object.hasOwn(switched, 'model'), false);
  assert.throws(() => store.update(randomUUID(), { name: '缺失' }), /找不到/);
  assert.equal(store.remove(fifth.id), true);
  assert.equal(store.remove(fifth.id), false);
  assert.equal(store.list().length, 4);

  fs.writeFileSync(path.join(root, 'presets.json'), '{');
  assert.deepEqual(store.list(), []);
  assert.equal(store.get(dsh.id), undefined);
  fs.rmSync(path.join(root, 'presets.json'));
  assert.deepEqual(store.list(), []);

  assert.deepEqual(presetToConversationOverrides(created), {
    engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', claudeMaxOutputTokens: 64000,
  });
  assert.deepEqual(presetToConversationOverrides(dsh), {
    engine: 'dsh', dshModel: 'magpie/auto/flash', dshEffort: 'high', dshTeam: true, dshMaxOutputTokens: null,
  });
  assert.deepEqual(presetToGlobalChanges(created), {
    engine: 'claude', claudeModel: 'opus', claudeEffort: 'high', claudeMaxOutputTokens: 64000,
  });
  assert.deepEqual(presetToGlobalChanges(fifth), {
    engine: 'dsh', dshModel: '', dshEffort: null, dshTeam: null,
  });

  assert.equal(checkPresetAvailability(open, { models: [] }).available, true);
  assert.equal(checkPresetAvailability(created, { models: [] }).available, true);
  const missing = checkPresetAvailability({ engine: 'opencode', model: 'fake/gone#max' },
    { models: ['fake/a'], variants: { 'fake/a': ['max'] } });
  assert.equal(missing.available, false);
  assert.equal(missing.missingModel, 'fake/gone#max');
  assert.match(missing.warning, /fake\/gone/);
  const missingEffort = checkPresetAvailability({ engine: 'claude', claudeModel: 'opus', claudeEffort: 'xhigh' },
    { models: ['sonnet', 'opus'], efforts: ['low', 'high'] });
  assert.equal(missingEffort.available, false);
  assert.equal(missingEffort.missingModel, 'opus');
  assert.match(missingEffort.warning, /xhigh/);
  assert.equal(checkPresetAvailability(created, { models: ['opus'], efforts: ['low', 'high'] }).available, true);
  assert.equal(checkPresetAvailability({ engine: 'dsh', dshModel: 'magpie/auto/a' }, { models: ['magpie/auto/a'] }).available, true);
  assert.equal(checkPresetAvailability({ engine: 'dsh', dshModel: 'magpie/auto/gone' }, { models: ['magpie/auto/a'] }).available, false);
});

test('命名预设面板 CRUD、opencode_session_config 只读展开与 open_panel 双入口', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/a' });

  const plain = await a.call('open_panel', {});
  const unbound = await a.call('open_panel', { conversationId: null });
  assert.ok(unbound._meta.opencodePanel);
  assert.equal(unbound._meta.focusConversationId, undefined);
  assert.equal(plain._meta.focusConversationId, undefined);
  assert.equal(plain._meta.focusWorkspace, undefined);
  assert.equal(plain._meta.uiLanguage, 'zh-CN');
  assert.equal(typeof plain._meta.opencodePanel, 'string');
  const focusId = randomUUID();
  const focused = await a.call('open_panel', { conversationId: focusId.toUpperCase(), workspace: '  ' + s.workspace + '  ' });
  assert.equal(focused._meta.focusConversationId, focusId.toLowerCase());
  assert.equal(focused._meta.focusWorkspace, s.workspace);

  const created = await a.call('preset', {
    panel: a.panel, action: 'create', name: 'Claude 高推理', engine: 'claude',
    claudeModel: 'opus', claudeEffort: 'high', maxOutputTokens: 64000,
  });
  assert.equal(created.isError, undefined, created.content[0].text);
  const preset = created.structuredContent.preset;
  assert.equal(preset.name, 'Claude 高推理');
  assert.equal(preset.engine, 'claude');
  assert.equal(created.structuredContent.presets.length, 1);
  const duplicate = await a.call('preset', {
    panel: a.panel, action: 'create', name: 'Claude 高推理', engine: 'opencode', model: 'fake/a',
  });
  assert.equal(duplicate.isError, true);
  assert.equal((await a.call('preset', { action: 'list' })).isError, true);
  assert.equal((await a.call('preset', { sessionToken: randomUUID(), action: 'list' })).isError, true);
  assert.equal((await a.call('preset', { panel: a.panel, action: 'create', name: 'Harness', engine: 'dsh', dshModel: 'magpie/auto/flash' })).isError, undefined);
  assert.equal((await a.call('preset', { panel: a.panel, action: 'create', name: '三', engine: 'opencode', model: 'fake/b' })).isError, undefined);
  assert.equal((await a.call('preset', { panel: a.panel, action: 'create', name: '四', engine: 'opencode', model: '' })).isError, undefined);
  assert.equal((await a.call('preset', { panel: a.panel, action: 'create', name: '五', engine: 'dsh', dshModel: '' })).isError, undefined);
  const full = await a.call('preset', { panel: a.panel, action: 'create', name: '六', engine: 'opencode', model: 'fake/a' });
  assert.equal(full.isError, true);
  assert.match(full.content[0].text, /最多/);
  assert.equal((await panel(a, 'preset', { action: 'list' })).presets.length, 5);

  const conversationId = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, alias: '原会话',
    overrides: { engine: 'opencode', model: 'fake/a#high' },
  });
  const file = path.join(s.data, 'conversations', conversationId + '.json');
  const before = fs.readFileSync(file, 'utf8');
  const expanded = await a.call('session_config', {
    conversationId, workspace: s.workspace, proposedPresetName: 'Claude 高推理',
    proposedOverrides: { paused: true, alias: '新别名' },
  });
  assert.equal(expanded.isError, undefined, expanded.content[0].text);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(expanded.structuredContent.proposedPreset.id, preset.id);
  assert.equal(expanded.structuredContent.proposedPreset.name, 'Claude 高推理');
  assert.equal(expanded.structuredContent.presets.length, 5);
  assert.equal(expanded.structuredContent.proposedOverrides.engine, 'claude');
  assert.equal(expanded.structuredContent.proposedOverrides.claudeModel, 'opus');
  assert.equal(expanded.structuredContent.proposedOverrides.claudeEffort, 'high');
  assert.equal(expanded.structuredContent.proposedOverrides.claudeMaxOutputTokens, 64000);
  assert.equal(expanded.structuredContent.proposedOverrides.paused, true);
  assert.equal(expanded.structuredContent.proposedOverrides.alias, '新别名');

  const byId = await a.call('session_config', {
    conversationId, workspace: s.workspace, proposedPresetId: preset.id,
  });
  assert.equal(byId.isError, undefined);
  assert.deepEqual(byId.structuredContent.proposedOverrides, presetToConversationOverrides(preset));
  const missingPreset = await a.call('session_config', {
    conversationId, workspace: s.workspace, proposedPresetName: '不存在的预设',
  });
  assert.equal(missingPreset.isError, true);
  assert.match(missingPreset.content[0].text, /预设/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  const token = byId.structuredContent.sessionToken;
  const tokenList = await a.call('preset', { sessionToken: token, action: 'list' });
  assert.equal(tokenList.isError, undefined);
  assert.equal(tokenList.structuredContent.presets.length, 5);
  const tokenCreate = await a.call('preset', { sessionToken: token, action: 'create', name: '越权', engine: 'opencode', model: 'fake/a' });
  assert.equal(tokenCreate.isError, true);

  const renamed = await panel(a, 'preset', { action: 'update', id: preset.id, name: 'Claude 最高' });
  assert.equal(renamed.preset.name, 'Claude 最高');
  const removed = await panel(a, 'preset', { action: 'remove', id: preset.id });
  assert.equal(removed.removed, true);
  assert.equal(removed.presets.length, 4);
});

test('opencode_open_panel 钩子直调与 call_mcp_tool 包装均注入会话上下文', windows, async (t) => {
  const s = scenario(t);
  const other = s.newWorkspace();
  const workspace = fs.realpathSync(s.workspace);
  const conversation = randomUUID();
  writeConversation(s, conversation, { paused: true });
  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":false}');
  const chat = hookSession(s, { conversationId: conversation });
  const multiRoot = { cwd: '', workspacePaths: [workspace, fs.realpathSync(other)], agentMode: 'read-only' };
  const direct = await chat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_open_panel', args: { conversationId: randomUUID() } },
    ...multiRoot,
  }, '只读分析');
  assert.equal(direct.decision, 'allow');
  assert.equal(direct.overwrite?.conversationId, conversation);
  assert.equal(direct.overwrite?.workspace, undefined);
  const wrapped = await chat.event('PreToolUse', {
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: 'opencode-executor_runner', ToolName: 'opencode_open_panel', Arguments: '{}',
    } },
    ...multiRoot,
  }, '只读分析');
  assert.equal(wrapped.decision, 'allow');
  assert.equal(JSON.parse(wrapped.overwrite?.Arguments).conversationId, conversation);
  assert.equal(JSON.parse(wrapped.overwrite?.Arguments).workspace, undefined);
  const single = await chat.event('PreToolUse', {
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_open_panel', args: {} },
    cwd: workspace, workspacePaths: [workspace], agentMode: 'read-only',
  }, '只读分析');
  assert.equal(single.overwrite?.conversationId, conversation);
  assert.equal(single.overwrite?.workspace, workspace);
});

test('宿主未给出有效会话编号时不接受模型猜测的目标', windows, async (t) => {
  const chat = hookSession(scenario(t));
  const args = { conversationId: randomUUID() };
  const direct = await chat.event('PreToolUse', {
    conversationId: undefined,
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_open_panel', args },
  });
  assert.equal(direct.overwrite.conversationId, null);
  const wrapped = await chat.event('PreToolUse', {
    conversationId: 'invalid',
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: 'opencode-executor_runner', ToolName: 'opencode_open_panel', Arguments: JSON.stringify(args),
    } },
  });
  assert.equal(JSON.parse(wrapped.overwrite.Arguments).conversationId, null);
  const inline = await chat.event('PreToolUse', {
    conversationId: undefined,
    toolCall: { name: 'mcp_opencode-executor_runner_opencode_session_config', args },
  });
  assert.equal(inline.decision, 'deny');
});

test('任务 configSource、opencode_job_session_config 鉴权与历史按会话筛选', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/global' });
  const globalResult = await a.call('execute_plan', {
    workspace: s.workspace, requestId: randomUUID(), plan: { goal: '全局任务', steps: ['执行'] },
  });
  const globalTicket = ticket(globalResult);
  await a.until(globalTicket);
  assert.equal(read(s.file(globalTicket, 'task.json')).configSource, 'global');

  await panel(a, 'project', { workspace: s.workspace, action: 'save', overrides: { ...inherit, model: 'fake/project' } });
  const projectResult = await a.call('execute_plan', {
    workspace: s.workspace, requestId: randomUUID(), plan: { goal: '项目任务', steps: ['执行'] },
  });
  const projectTicket = ticket(projectResult);
  await a.until(projectTicket);
  assert.equal(read(s.file(projectTicket, 'task.json')).configSource, 'project');

  const convA = randomUUID();
  const convB = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId: convA, workspace: s.workspace, alias: '会话甲',
    overrides: { engine: 'opencode', model: 'fake/a', opencodeMaxOutputTokens: 50000 },
  });
  await panel(a, 'conversation', {
    action: 'save', conversationId: convB, workspace: s.workspace, alias: '会话乙',
    overrides: { engine: 'opencode', model: 'fake/b' },
  });
  const resA = await a.call('execute_plan', {
    workspace: s.workspace, requestId: randomUUID(), conversationId: convA,
    plan: { goal: '会话甲任务', steps: ['执行'] },
  });
  const ticketA = ticket(resA);
  await a.until(ticketA);
  const taskA = read(s.file(ticketA, 'task.json'));
  assert.equal(taskA.configSource, 'conversation');
  assert.equal(taskA.conversationId, convA);
  const statusA = await a.status(ticketA);
  assert.equal(statusA.configSource, 'conversation');
  assert.equal(statusA.conversationId, convA);
  assert.equal(statusA.conversationTitle, '会话甲');

  const jobConfig = await a.call('job_session_config', { ticket: ticketA });
  assert.equal(jobConfig.isError, undefined, jobConfig.content[0].text);
  const payload = jobConfig.structuredContent;
  assert.equal(typeof payload.sessionToken, 'string');
  assert.equal(payload.conversation.conversationId, convA);
  assert.equal(payload.conversation.alias, '会话甲');
  assert.ok(Array.isArray(payload.presets));
  assert.equal(payload.language, 'zh-CN');
  assert.equal(payload.pluginVersion, read(path.join(plugin, 'plugin.json')).version);
  const authorized = await a.call('conversation', {
    sessionToken: payload.sessionToken, action: 'read', conversationId: convA, workspace: s.workspace,
  });
  assert.equal(authorized.isError, undefined);
  const crossed = await a.call('conversation', {
    sessionToken: payload.sessionToken, action: 'read', conversationId: convB, workspace: s.workspace,
  });
  assert.equal(crossed.isError, true);
  const noConversation = await a.call('job_session_config', { ticket: globalTicket });
  assert.equal(noConversation.isError, true);

  const manualTicket = randomUUID();
  fs.mkdirSync(path.dirname(s.file(manualTicket, 'task.json')), { recursive: true });
  fs.writeFileSync(s.file(manualTicket, 'task.json'), JSON.stringify({
    workspace: s.workspace, plan: '会话乙任务', engine: 'opencode', model: 'fake/b',
    conversationId: convB, configSource: 'conversation', createdAt: Date.now() + 1000,
  }));
  fs.writeFileSync(s.file(manualTicket, 'result.json'), JSON.stringify({ status: 'done', finishedAt: Date.now() }));

  const filtered = await panel(a, 'history', { conversationId: convA });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].ticket, ticketA);
  assert.equal(filtered.items[0].conversationId, convA);
  assert.equal(filtered.items[0].conversationTitle, '会话甲');
  assert.equal(filtered.items[0].configSource, 'conversation');
  assert.deepEqual(filtered.conversations.map((item) => item.conversationId).sort(), [convA, convB].sort());
  assert.equal(filtered.conversations.find((item) => item.conversationId === convA).title, '会话甲');

  const filteredB = await panel(a, 'history', { conversationId: convB });
  assert.equal(filteredB.total, 1);
  assert.equal(filteredB.items[0].ticket, manualTicket);
  assert.equal(filteredB.items[0].conversationTitle, '会话乙');
  const all = await panel(a, 'history', {});
  const ids = all.conversations.map((item) => item.conversationId);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes(convA) && ids.includes(convB));
  assert.equal(all.total, 4);
});

test('opencode_self_check 按会话有效配置检查并返回会话元信息与英文报告', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh', model: 'fake/global', dshEffort: 'low', outputDirectory: '全局产物' });
  await panel(a, 'project', {
    workspace: s.workspace, action: 'save',
    overrides: { ...inherit, engine: 'dsh', dshModel: 'primary/flash', dshEffort: 'max', outputDirectory: '项目产物' },
  });
  const conversationId = randomUUID();
  await panel(a, 'conversation', {
    action: 'save', conversationId, workspace: s.workspace, alias: '自检会话',
    overrides: { engine: 'opencode', model: 'fake/a#high', opencodeMaxOutputTokens: 45000, outputDirectory: '会话输出' },
  });
  const report = await panel(a, 'self_check', { conversationId });
  assert.equal(report.engine, 'opencode');
  assert.equal(report.conversation.conversationId, conversationId);
  assert.equal(report.conversation.title, '自检会话');
  assert.equal(report.conversation.workspace, fs.realpathSync(s.workspace));
  assert.equal(report.project.workspace, fs.realpathSync(s.workspace));
  assert.equal(report.project.engine, 'opencode');
  assert.equal(report.project.model, 'fake/a#high');
  assert.equal(report.project.outputDirectory, path.join(fs.realpathSync(s.workspace), '会话输出'));
  const models = report.checks.find((item) => item.id === 'models');
  assert.equal(models.status, 'ok');
  assert.match(models.message, /fake\/a#high/);

  await a.settings({ language: 'en' });
  const english = await panel(a, 'self_check', { conversationId });
  assert.equal(english.conversation.title, '自检会话');
  assert.equal(english.conversation.conversationId, conversationId);
  assert.equal(english.checks.find((item) => item.id === 'models').title, 'Execution model');
  assert.match(english.checks.find((item) => item.id === 'models').message, /Current selection found/);
});
