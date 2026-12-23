import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { plugin, packaged, read, scenario, ticket } from './helpers.mjs';
import { reviewRequest } from '../src/retry-review.mjs';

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
  assert.equal(first.lastPrompt, longPrompt);
  assert.ok(Number.isFinite(first.firstSeenAt) && first.updatedAt >= first.firstSeenAt);

  const readonly = '看一下这个文件的 IO 使用情况';
  assert.equal((await chat.event('PreToolUse', { toolCall: { name: 'read_file' } }, readonly)).decision, 'allow');
  const updated = read(file);
  assert.equal(updated.title, first.title);
  assert.equal(updated.lastPrompt, readonly);
  assert.equal(updated.firstSeenAt, first.firstSeenAt);
  assert.ok(updated.updatedAt >= first.updatedAt);

  fs.writeFileSync(path.join(s.data, 'preferences.json'), '{"autoExecute":true}');
  const readonlyChat = hookSession(s, { lastUserInput: readonly });
  const reminder = await readonlyChat.event('PreInvocation', { invocationNum: 0, initialNumSteps: 1 }, readonly);
  assert.match(reminder.injectSteps[0].systemMessage.systemMessage, /只读分析/);
  assert.equal(read(path.join(s.data, 'sessions', readonlyChat.conversationId.toLowerCase() + '.json')).lastPrompt, readonly);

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
