import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario, read } from './helpers.mjs';
import { permissionController, pendingPermission, decidePermission } from '../src/permissions.mjs';
import { initialWorkspace, outputTargets, pathHints, preflight, readScope, resolveTargets } from '../src/working-paths.mjs';
import { evaluateReport } from '../src/outcome.mjs';
import { probeCommand } from '../src/command-probe.mjs';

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
  test(engine + ' 跨目录交付自动预选目标项目，单次确认后在该目录交付并保留聊天绑定', windows, async t => {
    const s = scenario(t);
    install(s, engine);
    s.env.ACP_DELIVERY_TRACE = path.join(s.data, 'delivery.json');
    const project = s.newWorkspace();
    const pdf = path.join(project, '99乘法表.pdf');
    const a = await s.start();
    await a.settings({ enabled: true });
    const saved = await a.rawCall('project', { panel: a.panel, action: 'save', workspace: project,
      overrides: { engine, paused: false, model: null, outputDirectory: 'artifacts' } });
    assert.ok(!saved.isError, saved.content[0].text);
    // The same handoff can arrive as an ordinary plan or via the file-delivery hook.
    const delivery = engine !== 'opencode';
    const task = { ...args(s.workspace, { goal: '在 ' + project + ' 目录下生成九九乘法表',
      inputPaths: [project], outputPaths: [pdf] }), suggestedWorkspace: project };
    if (delivery) task.requestId = 'file-delivery-v1-' + 'a'.repeat(64);
    const pending = await a.rawCall('execute_plan', task);
    assert.ok(!pending.isError, pending.content[0].text);
    const { ticket, status } = pending.structuredContent;
    assert.equal(status, 'awaiting_confirmation');
    const { choice } = await a.status(ticket);
    assert.equal(choice.workspace, s.workspace);
    assert.deepEqual(s.jobs(), []);
    assert.ok(!fs.existsSync(s.env.ACP_DELIVERY_TRACE));
    assert.ok(!fs.existsSync(pdf));
    const initial = choice.access.initial;
    assert.equal(initial?.workspace, project);
    assert.equal(initial.engine, engine);
    assert.equal(initial.source, 'project');
    assert.equal(initial.output, path.join(project, 'artifacts'));
    assert.deepEqual(initial.targets, [pdf]);
    const result = await a.rawCall('execution_choice', { ticket, token: choice.token, action: 'confirm',
      selection: initial.defaults[initial.engine], access: { workspace: initial.workspace, permissionMode: 'smart' } });
    assert.ok(!result.isError, result.content[0].text);
    const done = await a.until(ticket, 'done');
    assert.deepEqual(read(s.env.ACP_DELIVERY_TRACE), { cwd: project, session: project });
    assert.deepEqual(done.artifacts, [pdf]);
    assert.ok(fs.statSync(pdf).size > 0);
    assert.ok(!fs.existsSync(path.join(s.workspace, path.basename(pdf))));
    const actual = read(s.file(ticket, 'task.json'));
    assert.equal(actual.engine, engine);
    assert.equal(Boolean(actual.fileDelivery), delivery);
    assert.equal(actual.workspace, project);
    assert.equal(actual.chatWorkspace, s.workspace);
    assert.equal(actual.conversationId, task.conversationId);
    assert.deepEqual(actual.readScope, []);
    assert.deepEqual(actual.realTargets, initial.targets);
    assert.equal(actual.outputDirectory, initial.output);
    const instructions = fs.readFileSync(s.file(ticket, 'plan.md'), 'utf8');
    assert.match(instructions, /定位程序优先用 Get-Command 或 command -v/);
    assert.match(instructions, /权限被拒绝或超时后，不要换工具或改写命令重复申请同一操作/);
    assert.equal(read(path.join(s.data, 'sessions', task.conversationId + '.json')).workspace, s.workspace);
    const next = await a.rawCall('execute_plan', { ...args(s.workspace), conversationId: task.conversationId });
    const { choice: followup } = await a.status(next.structuredContent.ticket);
    assert.equal(followup.access.initial?.workspace ?? followup.workspace, s.workspace);
    assert.deepEqual(s.jobs(), [ticket]);
  });

  test(engine + ' 同一工作目录的大小写变化不拦截，任务传入实际路径', windows, async t => {
    const s = scenario(t);
    install(s, engine);
    const workspace = path.join(s.workspace, 'ID4410_B5Pro_code', 'Project', 'vscode_eide');
    fs.mkdirSync(workspace, { recursive: true });
    const a = await s.start();
    await a.settings({ enabled: true, engine });
    const task = args(workspace.toLowerCase());
    const { ticket } = (await a.rawCall('execute_plan', task)).structuredContent;
    const { choice } = await a.status(ticket);
    assert.equal(choice.workspace, workspace);
    const result = await a.rawCall('execution_choice', { ticket, token: choice.token, action: 'confirm',
      selection: choice.defaults[engine], access: { workspace: workspace.toLowerCase(), permissionMode: 'smart' } });
    assert.ok(!result.isError, result.content[0].text);
    await a.until(ticket, 'done');
    assert.equal(read(s.file(ticket, 'task.json')).workspace, workspace);
  });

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

test('工程切换后预览和交付核对使用同一目录，错误文件名即使退出码为零也不能成功', windows, async t => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const project = s.newWorkspace();
  for (const name of ['要求的文件.pdf', '交付文档.pdf']) {
    const task = args(s.workspace, { goal: '生成PDF', outputPaths: [name] });
    const { ticket } = (await a.rawCall('execute_plan', task)).structuredContent;
    const { choice } = await a.status(ticket);
    const bind = { ticket, token: choice.token };
    const { structuredContent: view } = await a.rawCall('execution_preview', { ...bind, workspace: project.toLowerCase() });
    assert.deepEqual(view.targets, [path.join(project, 'opencode-output', name)]);
    const result = await a.rawCall('execution_choice', { ...bind, action: 'confirm', selection: choice.defaults.opencode,
      access: { workspace: project.toLowerCase(), permissionMode: 'smart' } });
    assert.ok(!result.isError, result.content[0].text);
    const state = await a.until(ticket, name === '交付文档.pdf' ? 'done' : 'failed');
    assert.equal(state.exitCode, 0);
    if (state.status === 'failed') {
      assert.match(state.problem, /未在指定位置核实/);
      assert.equal(state.artifacts, undefined);
      assert.doesNotMatch(state.summary ?? '', /SUCCESS/);
    }
    assert.deepEqual(read(s.file(ticket, 'task.json')).realTargets, view.targets);
  }
});

test('检查命令只核对当前路径，特殊字符不进入脚本，目录被替换时仍然阻止', windows, async t => {
  const s = scenario(t);
  const workspace = path.join(s.workspace, "A [B] & 'C' $test");
  fs.mkdirSync(workspace);
  const job = { workspace, outputDirectory: path.join(workspace, 'out') };
  assert.match(await probeCommand(workspace, { harness: true }), /^(ok|risk|unknown)$/);
  preflight({ ...job, workspace: workspace.toLowerCase() });
  fs.rmdirSync(workspace);
  await assert.rejects(probeCommand(workspace), /PowerShell/);
  fs.symlinkSync(s.newWorkspace(), workspace, 'junction');
  assert.throws(() => preflight(job), /工作目录指向已变更/);
});

test('交付核对拒绝未声明的外部文件、越界联接和排队期间改指的目标', windows, t => {
  const s = scenario(t);
  const outside = path.join(s.newWorkspace(), 'result.bin');
  fs.writeFileSync(outside, 'data');
  const job = { workspace: s.workspace, directory: s.data, reviewOwner: 'antigravity', plan: '交付',
    outputDirectory: path.join(s.workspace, 'out') };
  job.realOutput = preflight(job);
  const report = '[SUCCESS] 已完成\n[FILE] ' + outside;
  assert.equal(evaluateReport(job, report, true).status, 'failed');
  job.outputPaths = [outside];
  job.realTargets = resolveTargets(job);
  assert.equal(evaluateReport(job, report, true).status, 'done');
  assert.throws(() => resolveTargets({ ...job, fileDelivery: true }), /计划交付/);
  job.outputPaths = ['./build/result.bin'];
  job.realTargets = resolveTargets(job);
  assert.deepEqual(outputTargets(job), [path.join(s.workspace, 'build', 'result.bin')]);
  const link = path.join(s.workspace, 'build');
  fs.symlinkSync(path.dirname(outside), link, 'junction');
  assert.throws(() => preflight(job), /超出工作区|指向已变更/);
  assert.equal(evaluateReport(job, '[SUCCESS] 已完成\n[FILE] ' + path.join(link, 'result.bin'), true).status, 'failed');
});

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
  assert.equal(retry.choice.access.initial?.workspace ?? retry.choice.workspace, s.workspace);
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
  const pending = await a.rawCall('execute_plan', { ...args(s.workspace, { inputPaths: [project],
    outputPaths: [path.join(project, 'result.pdf')], managedChecks: [{ name: 'pwd', command: 'Get-Location' }] }),
    suggestedWorkspace: project });
  const { ticket } = pending.structuredContent;
  const { choice } = await a.status(ticket);
  const binding = { ticket, token: choice.token };
  const access = { workspace: project, permissionMode: 'smart' };
  const confirm = { ...binding, action: 'confirm', selection: choice.defaults.opencode, access };
  assert.match((await a.rawCall('execution_choice', confirm)).content[0].text, /检查命令/);
  const view = (await a.rawCall('execution_preview', { ...binding, workspace: project })).structuredContent;
  assert.equal(view.commands[0].directory, project);
  assert.ok(view.checkApproval);
  assert.equal(choice.access.initial?.workspace, project);
  assert.deepEqual(choice.access.initial.commands, view.commands);
  assert.equal(choice.access.initial.checkApproval, view.checkApproval);
  access.checkApproval = choice.access.initial.checkApproval;
  await a.rawCall('project', { panel: a.panel, workspace: project, action: 'save',
    overrides: { paused: true, model: null, outputDirectory: null } });
  assert.match((await a.rawCall('execution_choice', confirm)).content[0].text, /暂停/);
  assert.deepEqual(s.jobs(), []);
});

test('只声明外部交付文件也可预填，暂停的目标项目保持阻止状态', windows, async t => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const folder = s.newWorkspace();
  const outputPaths = [path.join(folder, '交付文档.pdf')];
  const pending = await a.rawCall('execute_plan', args(s.workspace, { outputPaths }));
  const { ticket } = pending.structuredContent;
  const { choice } = await a.status(ticket);
  assert.equal(choice.access.initial.workspace, folder);
  assert.deepEqual(choice.access.initial.targets, outputPaths);
  assert.deepEqual(choice.access.suggestions, [folder]);
  await a.rawCall('project', { panel: a.panel, workspace: folder, action: 'save',
    overrides: { paused: true, model: null, outputDirectory: null } });
  const blocked = await a.status(ticket);
  assert.equal(blocked.choice.access.initial, undefined);
  assert.match(blocked.choice.access.previewError, /暂停/);
  assert.deepEqual(s.jobs(), []);
});

test('只预填明确工程或唯一的本地交付目录，不从输入、正文或冲突的路径推断写入范围', windows, t => {
  const s = scenario(t);
  const folder = s.newWorkspace();
  const other = s.newWorkspace();
  const file = path.join(folder, '表格.pdf');
  const manual = path.join(other, '指南.txt');
  fs.writeFileSync(manual, 'manual');
  const choose = fields => {
    const task = { workspace: s.workspace, outputDirectory: path.join(s.workspace, 'out'), plan: folder, ...fields };
    return initialWorkspace(task, pathHints(task).recommended);
  };
  assert.equal(choose({ suggestedWorkspace: folder.toLowerCase(), inputPaths: [manual] }), folder);
  assert.equal(choose({ outputPaths: [file, path.join(folder, '另一个.pdf')] }), folder);
  assert.equal(choose({ inputPaths: [folder], outputPaths: [file] }), folder);
  for (const fields of [
    {}, { inputPaths: [manual] }, { inputPaths: [folder] }, { outputPaths: ['表格.pdf'] },
    { outputPaths: [path.join(s.workspace, 'subfolder', 'x')] },
    { outputPaths: [file, path.join(other, '附录.pdf')] }, { outputPaths: [file, 'relative.txt'] },
    { outputPaths: [file], inputPaths: ['relative.txt'] },
    { outputPaths: [file], suggestedWorkspace: other }, { outputPaths: [path.join(folder, 'missing', 'x')] },
    { outputPaths: [file], managedChecks: [{ command: 'pwd' }] }, { outputPaths: [file], retryOf: 'previous' },
    { suggestedWorkspace: path.parse(folder).root }, { outputPaths: [path.join(path.parse(folder).root, 'a.pdf')] },
    { outputPaths: ['\\\\server\\share\\file.txt'] },
  ]) assert.equal(choose(fields), undefined, JSON.stringify(fields));
  const link = path.join(other, 'link');
  fs.symlinkSync(folder, link, 'junction');
  assert.equal(choose({ suggestedWorkspace: link }), undefined);
  assert.equal(choose({ outputPaths: [path.join(link, 'x')] }), undefined);
});

test('迟到的确认不能重建另一个窗口已经提交并被执行器消费的授权', windows, t => {
  const { data: directory } = scenario(t);
  const token = randomUUID();
  const pending = path.join(directory, 'permission.json');
  const answer = path.join(directory, 'permission-' + token + '.json');
  fs.writeFileSync(pending, JSON.stringify({ token, expiresAt: Date.now() + 30_000 }));
  // Pause this caller between reading the request and publishing its decision.
  const delayed = { directory, get conversationId() {
    decidePermission({ directory }, { token, decision: 'deny' });
    fs.unlinkSync(pending);
    fs.unlinkSync(answer);
    return undefined;
  } };
  assert.throws(() => decidePermission(delayed, { token, decision: 'once' }), /授权/);
  assert.ok(!fs.existsSync(answer));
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
