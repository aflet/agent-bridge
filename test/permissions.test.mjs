import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario, read } from './helpers.mjs';
import { permissionController, pendingPermission, decidePermission } from '../src/permissions.mjs';
import { preflight, readScope } from '../src/working-paths.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
const args = (workspace, extra) => ({ workspace, conversationId: randomUUID(), requestId: randomUUID(),
  plan: { goal: '目录确认', steps: ['按方案执行'], ...extra } });

function install(s, engine) {
  if (engine === 'opencode') return;
  const fixture = engine === 'dsh' ? 'harness' : 'claude';
  const script = fileURLToPath(new URL('fixtures/' + fixture + '.cjs', import.meta.url));
  const directory = s.env.PATH.split(path.delimiter)[0];
  for (const name of engine === 'dsh' ? ['dsh'] : ['claude', 'claude-agent-acp']) {
    fs.writeFileSync(path.join(directory, name + '.cmd'),
      '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  }
}

async function nextPermission(client, ticket, previous) {
  const until = Date.now() + 25_000;
  do {
    const job = await client.status(ticket);
    if (job.permission && job.permission.token !== previous) return job.permission;
    if (!['running', 'queued', 'starting'].includes(job.status)) assert.fail(JSON.stringify(job));
    await delay(100);
  } while (Date.now() < until);
  assert.fail('未收到权限请求');
}

for (const engine of ['opencode', 'dsh', 'claude']) {
  test(engine + ' 单次授权保留同一 ACP 会话，隔离跨窗口、重复和过期点击', windows, async t => {
    const s = scenario(t);
    install(s, engine);
    if (engine === 'dsh') s.env.ACP_ASK_BY_ID = '1';
    s.env.ACP_INTERACTIVE = '2';
    s.env.ACP_TRACE = path.join(s.data, 'trace');
    const [a, b] = await Promise.all([s.start(), s.start()]);
    const task = args(s.workspace);
    await a.settings({ enabled: true, engine, permissionMode: 'ask' });
    const result = await a.call('execute_plan', task);
    assert.ok(!result.isError, result.content[0].text);
    const { ticket } = result.structuredContent;
    const first = await nextPermission(a, ticket);
    assert.equal(first.kind, 'execute');
    assert.equal(first.reusable, false);
    assert.equal(first.command, 'Get-Location');
    assert.equal(first.conversationId, task.conversationId);
    const item = (await b.rawCall('tasks', { panel: b.panel })).structuredContent.items.find(i => i.ticket === ticket);
    assert.equal(item.permission.token, first.token);
    const once = { ticket, token: first.token, conversationId: task.conversationId, decision: 'once' };
    assert.ok((await b.rawCall('permission', { ...once, conversationId: randomUUID() })).isError);
    assert.ok((await a.rawCall('permission', { ...once, decision: 'task' })).isError);
    const submissions = await Promise.all([a, b].map(client => client.rawCall('permission', once)));
    assert.equal(submissions.filter(r => !r.isError).length, 1);
    const second = await nextPermission(b, ticket, first.token);
    assert.ok((await a.rawCall('permission', once)).isError);
    assert.ok(!(await b.rawCall('permission', { ...once, token: second.token })).isError);
    const resultAfter = await a.until(ticket, 'done');
    assert.match(resultAfter.summary, /confirmed 2/);
    assert.equal(resultAfter.permission, undefined);
    assert.equal(fs.readFileSync(s.env.ACP_TRACE, 'utf8').split('session/prompt').length, 2);
    assert.equal(fs.existsSync(s.file(ticket, 'permission.json')), false);
    assert.ok(!JSON.stringify(await a.rawCall('await_result', { ticket })).includes(first.token));
  });
}

test('智能授权只复用同一任务的同一文件，重试允许更换工程，严格模式拒绝额外请求', windows, async t => {
  const s = scenario(t);
  const project = s.newWorkspace();
  const manual = path.join(s.newWorkspace(), 'manual.txt');
  fs.writeFileSync(manual, 'example');
  s.env.ACP_INTERACTIVE = '2';
  s.env.ACP_ASK_FILE = manual;
  const a = await s.start();
  await a.settings({ enabled: true, permissionMode: 'strict' });
  const task = { ...args(s.workspace), suggestedWorkspace: project };
  const { ticket } = (await a.call('execute_plan', task)).structuredContent;
  const failed = await a.until(ticket, 'failed');
  assert.match(failed.problem, /严格模式/);
  const retry = (await a.rawCall('job_retry', { ticket })).structuredContent;
  assert.ok(retry.choice.access.suggestions.includes(project));
  const bind = { ticket: retry.ticket, token: retry.choice.token };
  const confirmation = await a.rawCall('execution_choice', { ...bind, action: 'confirm', selection: retry.choice.defaults.opencode,
    access: { workspace: project, permissionMode: 'smart' } });
  assert.ok(!confirmation.isError, confirmation.content[0].text);
  const request = await nextPermission(a, retry.ticket);
  assert.equal(request.reusable, true);
  assert.ok(!(await a.rawCall('permission', { ticket: retry.ticket, token: request.token, decision: 'task',
    conversationId: task.conversationId })).isError);
  assert.match((await a.until(retry.ticket, 'done')).summary, /confirmed 2/);
  assert.equal(read(s.file(retry.ticket, 'task.json')).workspace, project);
  assert.equal(read(path.join(s.data, 'sessions', task.conversationId + '.json')).workspace, s.workspace);
  assert.equal((await a.settings()).structuredContent.permissionMode, 'strict');
  await a.settings({ permissionMode: 'smart' });
  const next = (await a.call('execute_plan', args(s.workspace))).structuredContent.ticket;
  const waiting = await nextPermission(a, next);
  assert.notEqual(request.token, waiting.token);
  await a.stop(next);
  const stopped = await a.until(next, 'stopped');
  assert.equal(stopped.permission, undefined);
  assert.equal(stopped.exitCode, null);
  assert.equal(stopped.canRetry, undefined);
  assert.ok((await a.rawCall('permission', { ticket: next, token: waiting.token, decision: 'once',
    conversationId: waiting.conversationId })).isError);
});

test('切换目录加载目标项目配置，输入路径校验失败可修正，附加只读路径限本次', windows, async t => {
  const s = scenario(t);
  const project = s.newWorkspace();
  const input = path.join(s.newWorkspace(), '手册.txt');
  fs.writeFileSync(input, 'data');
  s.env.ACP_INTERACTIVE = '1';
  s.env.ACP_ASK_FILE = input;
  const a = await s.start();
  await a.settings({ enabled: true });
  const overrides = { engine: 'opencode', model: 'fake/b', paused: false, outputDirectory: 'artifacts' };
  await a.rawCall('project', { panel: a.panel, action: 'save', workspace: project, overrides });
  const pending = await a.rawCall('execute_plan', { ...args(s.workspace, { inputPaths: [input] }), suggestedWorkspace: project });
  const { ticket } = pending.structuredContent;
  const { choice } = await a.status(ticket);
  assert.ok(choice.access.suggestions.includes(project));
  assert.ok(choice.access.inputs.includes(input));
  const binding = { ticket, token: choice.token };
  const result = (await a.rawCall('execution_preview', { ...binding, workspace: project })).structuredContent;
  assert.equal(result.defaults.opencode.model, 'fake/b');
  assert.equal(result.source, 'project');
  const confirm = { ...binding, action: 'confirm', selection: result.defaults.opencode };
  const access = { workspace: project, permissionMode: 'smart' };
  assert.ok((await a.rawCall('execution_choice', { ...confirm, access })).isError);
  assert.deepEqual(s.jobs(), []);
  const start = await a.rawCall('execution_choice', { ...confirm, access: { ...access, readPaths: [input] } });
  assert.ok(!start.isError, start.content[0].text);
  await a.until(ticket, 'done');
  const actual = read(s.file(ticket, 'task.json'));
  assert.equal(actual.workspace, project);
  assert.equal(actual.outputDirectory, path.join(project, 'artifacts'));
  assert.equal(actual.model, 'fake/b');
  assert.deepEqual(actual.readScope, [{ path: input, directory: false }]);
});

test('新目录暂停时禁止委托，检查命令需在新目录重新确认', windows, async t => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const project = s.newWorkspace();
  const pending = await a.rawCall('execute_plan', args(s.workspace, { managedChecks: [{ name: 'pwd', command: 'Get-Location' }] }));
  const { ticket } = pending.structuredContent;
  const { choice } = await a.status(ticket);
  const binding = { ticket, token: choice.token };
  const access = { workspace: project, permissionMode: 'smart' };
  const confirm = { ...binding, action: 'confirm', selection: choice.defaults.opencode, access };
  assert.match((await a.rawCall('execution_choice', confirm)).content[0].text, /检查命令/);
  const view = (await a.rawCall('execution_preview', { ...binding, workspace: project })).structuredContent;
  assert.equal(view.commands[0].directory, project);
  access.checkApproval = view.checkApproval;
  await a.rawCall('project', { panel: a.panel, workspace: project, action: 'save',
    overrides: { paused: true, model: null, outputDirectory: null } });
  assert.match((await a.rawCall('execution_choice', confirm)).content[0].text, /暂停/);
  assert.deepEqual(s.jobs(), []);
});

test('超时、敏感命令、目录联接越界和重复授权均不放行', windows, async t => {
  const s = scenario(t);
  const manual = path.join(s.newWorkspace(), 'manual.txt');
  fs.writeFileSync(manual, 'example');
  const link = path.join(s.workspace, 'link');
  fs.symlinkSync(path.dirname(manual), link, 'junction');
  const job = { workspace: s.workspace, directory: s.data, stopRequest: path.join(s.data, 'stop.request'),
    outputDirectory: s.workspace, permissionMode: 'smart' };
  const inputPaths = [path.join(link, 'manual.txt')];
  assert.throws(() => preflight({ ...job, inputPaths }), /工作目录外/);
  assert.throws(() => preflight({ ...job, outputDirectory: manual }), /产物目录/);
  assert.throws(() => preflight({ ...job, inputPaths: ['missing.txt'] }), /输入/);
  preflight({ ...job, inputPaths, readScope: readScope([manual]) });
  const session = permissionController(job, { lifetime: 250 });
  const controller = new AbortController();
  const request = toolCall => session.request({ toolCall, options: [
    { kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }] }, controller.signal);
  const result = request({ kind: 'read', rawInput: { path: inputPaths[0] } });
  await delay(20);
  const pending = pendingPermission(s.data);
  assert.ok(pending);
  assert.equal((await result).outcome.outcome, 'cancelled');
  assert.throws(() => decidePermission(job, { token: pending.token, decision: 'once' }));
  assert.match(session.problem(), /超时/);
  assert.equal((await request({ kind: 'execute', rawInput: { command: 'echo password=secret' } })).outcome.outcome, 'cancelled');
  assert.equal(pendingPermission(s.data), undefined);
});

test('并发请求依次展示，拒绝不授权，取消会话清理剩余等待', windows, async t => {
  const s = scenario(t);
  const job = { workspace: s.workspace, directory: s.data, stopRequest: path.join(s.data, 'stop.request'),
    permissionMode: 'smart', engine: 'dsh' };
  const session = permissionController(job);
  const controller = new AbortController();
  const request = command => session.request({ toolCall: { kind: 'other', title: 'pwsh', rawInput: { command } },
    options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'no' }] }, controller.signal);
  const a = request('Get-Location');
  const b = request('Get-Date');
  await delay(10);
  const first = pendingPermission(s.data);
  assert.equal(first.command, 'Get-Location');
  decidePermission(job, { token: first.token, decision: 'deny' });
  assert.equal((await a).outcome.optionId, 'no');
  const second = pendingPermission(s.data);
  assert.equal(second.command, 'Get-Date');
  assert.throws(() => decidePermission(job, { token: first.token, decision: 'once' }));
  controller.abort();
  assert.equal((await b).outcome.outcome, 'cancelled');
  assert.ok(!fs.existsSync(path.join(s.data, 'permission.json')));
});
