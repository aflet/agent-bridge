import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { scenario, read, ticket } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
function harness(t, options) {
  const s = scenario(t, options);
  const cli = path.join(s.env.PATH.split(path.delimiter)[0], 'dsh.cmd');
  const script = fileURLToPath(new URL('./fixtures/harness.cjs', import.meta.url));
  fs.writeFileSync(cli, '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  s.calls = () => fs.readFileSync(path.join(s.workspace, 'harness.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return s;
}

async function submit(a, s, goal, requestId = randomUUID(), extra = {}) {
  const receipt = await a.call('execute_plan', { workspace: s.workspace, requestId,
    plan: { goal, steps: ['按原方案实施'], ...extra } });
  assert.ok(!receipt.isError, receipt.content[0].text);
  assert.equal(receipt.structuredContent.status, 'accepted');
  assert.equal(receipt.structuredContent.engine, 'dsh');
  assert.match(receipt.structuredContent.message, /DeepSeek Harness/);
  return ticket(receipt);
}

function assertHarnessRun(s, id, call, effort, team) {
  const task = read(s.file(id, 'task.json'));
  assert.equal(call.controls.reasoning_effort, effort);
  assert.deepEqual(call.args.slice(0, 3), ['--profile', 'acp', '--patch']);
  assert.equal(task.engine, 'dsh');
  assert.equal(task.dshEffort, effort);
  assert.equal(task.dshTeam, team);
  assert.equal(task.model, undefined);
  const rows = call.patches.flatMap((text) => parse(text));
  const plugin = rows.flatMap(row => row.insert ?? []).find(item => item.id === 'executor-output-limit');
  assert.equal(plugin.config.noTestCode, false);
  assert.equal(plugin.config.maxOutputTokens, task.maxOutputTokens);
  const model = rows.findLast((row) => row.id === 'agent-default-model')?.config;
  const board = rows.findLast((row) => row.id === 'agent-team')?.config;
  assert.equal(model?.reasoningEffort, effort);
  assert.equal(model.provider, 'fixture-provider');
  assert.equal(model.model, 'fixture-name');
  assert.equal(board?.defaultEnabled, team);
  assert.equal(board.maxTasks, 13);
}

test('开启协作后按需分工，允许独立交付，保留真实成员和执行状态', windows, async t => {
  const s = harness(t, { omitCLI: true });
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh', dshTeam: true, dshEffort: 'max' });
  const id = await submit(a, s, '协作场景分工');
  const answer = (await a.call('await_result', { ticket: id })).structuredContent;
  assert.equal(answer.status, 'done');
  assert.deepEqual(answer.team, { total: 3, members: [
    { name: 'waves', role: '海浪效果', status: 'done' },
    { name: 'sky', role: '昼夜变化', status: 'done' },
  ] });
  assert.deepEqual((await a.status(id)).activity.team, answer.team);
  assert.deepEqual((await a.settings()).structuredContent.last.activity.team, answer.team);
  const history = (await a.call('history', { panel: a.panel })).structuredContent.items[0];
  assert.equal(history.dshTeam, true);
  assert.deepEqual(history.activity.team, answer.team);
  assert.deepEqual(Object.keys(history.activity.startup.durations), ['prepare', 'initialize', 'session', 'configure']);
  assert.deepEqual(history.activity.startup, (await a.status(id)).activity.startup);
  assert.ok(history.activity.startup.totalMs >= 0);
  const [call] = s.calls();
  assert.doesNotMatch(call.prompt, /团队协作|子智能体|subagent|委派/);
  assert.equal(parse(call.patches[0]).find(row => row.id === 'agent-team').config.defaultEnabled, true);
  const solo = await a.until(await submit(a, s, '协作场景空任务单'), 'done');
  assert.deepEqual(solo.activity.team, { total: 1, members: [] });
  assert.equal((await a.until(await submit(a, s, '无团队记录'), 'done')).activity.team, undefined);
  const recovered = await a.until(await submit(a, s, '协作场景失败'), 'done');
  assert.equal(recovered.activity.team.members[0].status, 'failed');
  await a.settings({ dshTeam: false });
  const violation = await a.until(await submit(a, s, '协作场景分工'), 'failed');
  assert.match(violation.problem, /团队协作已关闭/);
  assert.equal(s.calls().at(-1).prompt, call.prompt);
});

test('失败后重试获得独立回传，原记录保留，重复取结果不重跑', windows, async t => {
  const s = harness(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh' });
  const id = await submit(a, s, '首次失败');
  const original = await a.call('await_result', { ticket: id });
  assert.equal(original.structuredContent.status, 'failed');
  fs.writeFileSync(path.join(s.workspace, 'retry-allowed'), '');
  const b = await s.start();
  const attempts = await Promise.all([a, b].map(client => client.call('job_retry', { ticket: id })));
  for (const attempt of attempts) assert.ok(!attempt.isError, attempt.content[0].text);
  assert.equal(attempts.filter(r => r.structuredContent?.created).length, 1);
  const next = attempts[0].structuredContent.ticket;
  assert.equal(next, attempts[1].structuredContent.ticket);
  assert.equal(attempts[0].structuredContent.retryOf, id);
  assert.equal((await a.status(next)).reviewReturned, undefined);
  const response = await b.call('await_result', { ticket: next });
  assert.equal(response.structuredContent.status, 'done');
  assert.equal(response.structuredContent.retryOf, id);
  assert.equal(response.structuredContent.ticket, next);
  assert.match(response.content[0].text, /更新后的审查结论/);
  assert.equal((await a.status(next)).reviewReturned, true);
  assert.equal((await a.status(id)).status, 'failed');
  assert.equal((await a.status(id)).retryTicket, next);
  assert.deepEqual((await a.call('await_result', { ticket: next })).structuredContent, response.structuredContent);
  assert.equal(s.calls().length, 2);
});

test('4.6.0 保存的强制选项在全局、项目和重试中均按开启处理，保留原始记录', windows, async t => {
  const s = harness(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh' });
  const file = path.join(s.data, 'harness.json');
  fs.writeFileSync(file, JSON.stringify({ dshTeam: 'required', dshEffort: 'max' }));
  assert.equal((await a.settings()).structuredContent.dshTeam, true);
  await a.settings({ dshTeam: false });
  const project = action => a.call('project', { panel: a.panel, workspace: s.workspace, action,
    ...(action === 'save' && { overrides: { model: null, outputDirectory: null, paused: false, dshTeam: true } }) });
  await project('save');
  const folder = path.join(s.data, 'projects');
  const config = path.join(folder, fs.readdirSync(folder)[0]);
  const prior = read(config);
  prior.overrides.dshTeam = 'required';
  fs.writeFileSync(config, JSON.stringify(prior));
  const state = (await project('read')).structuredContent;
  assert.equal(state.overrides.dshTeam, true);
  assert.equal(state.effective.dshTeam, true);
  const id = await submit(a, s, '首次失败');
  await a.until(id, 'failed');
  const snapshot = s.file(id, 'task.json');
  fs.writeFileSync(snapshot, JSON.stringify({ ...read(snapshot), dshTeam: 'required' }));
  fs.writeFileSync(path.join(s.workspace, 'retry-allowed'), '');
  const retry = await a.call('job_retry', { ticket: id });
  assert.ok(!retry.isError, retry.content[0].text);
  const next = (await a.status(id)).retryTicket;
  await a.until(next, 'done');
  assert.equal(read(snapshot).dshTeam, 'required');
  assertHarnessRun(s, next, s.calls()[1], 'max', true);
  assert.doesNotMatch(s.calls()[1].prompt, /强制团队协作/);
});

test('项目独立选用 Harness，单次交接、事件卡、成品和本机检查按原会话回传', windows, async (t) => {
  const s = harness(t, { omitCLI: true });
  const a = await s.start();
  await a.settings({ enabled: true, model: 'example/fast#max', dshEffort: 'low', dshTeam: true });
  const project = await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'save',
    overrides: { paused: false, engine: 'dsh', model: null, outputDirectory: null, dshEffort: 'max', dshTeam: false, dshMaxOutputTokens: 120123 } });
  assert.ok(!project.isError);
  const request = randomUUID();
  const id = await submit(a, s, '生成文件 中文样例.txt & %PATH% | 中文', request, {
    managedChecks: [{ name: '本地检查', command: 'Add-Content -Path ./checked.txt -Value once' }],
  });
  await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'reset' });
  assert.equal(await submit(a, s, '相同请求重放', request), id);
  assert.deepEqual(s.jobs(), [id]);
  const result = await a.call('await_result', { ticket: id });
  const done = result.structuredContent;
  assert.equal(done?.status, 'done', result.content[0].text);
  assert.equal(done.engine, 'dsh');
  assert.match(result.content[0].text, /DeepSeek Harness 执行完成/);
  assert.doesNotMatch(result.content[0].text, /RAW_RESULT|INTERMEDIATE_TEXT/);
  const workspace = fs.realpathSync.native(s.workspace);
  assert.deepEqual(done.artifacts, [path.join(workspace, '中文样例.txt')]);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'checked.txt'), 'utf8').trim(), 'once');
  assert.equal(read(s.file(id, 'result.json')).session, 'session-local-test');
  const [call, ...more] = s.calls();
  assert.equal(more.length, 0);
  assertHarnessRun(s, id, call, 'max', false);
  assert.equal(fs.realpathSync.native(call.cwd), workspace);
  assert.deepEqual(call.attachments, []);
  assert.match(call.prompt, /中文样例\.txt & %PATH% \| 中文/);
  assert.doesNotMatch(call.prompt, /example\/fast|OpenCode/);
  assert.ok(!call.args.includes('--model'));
  const status = await a.status(id);
  assert.equal(status.engine, 'dsh');
  assert.equal(status.activity.tools, 1);
  assert.equal(status.activity.steps, 1);
  const history = await a.call('history', { panel: a.panel });
  assert.equal(history.structuredContent.items[0].engine, 'dsh');
  assert.equal(history.structuredContent.items[0].maxOutputTokens, 120123);
  assert.equal(history.structuredContent.items[0].dshEffort, 'max');
  assert.equal(history.structuredContent.items[0].dshTeam, false);
  assert.equal((await a.settings()).structuredContent.last.engine, 'dsh');
  assert.ok(!fs.existsSync(s.file(id, 'temp')));
});

test('Harness 失败后修改全局设置，重试沿用原引擎、方案、推理等级和团队开关', windows, async (t) => {
  const s = harness(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh', dshEffort: 'high', dshTeam: true });
  const id = await submit(a, s, '首次失败');
  const first = await a.until(id);
  assert.equal(first.status, 'failed');
  assert.match(first.problem, /cancelled/);
  assert.doesNotMatch(first.summary || '', /SUCCESS/);
  await a.settings({ engine: 'opencode', dshEffort: 'low', dshTeam: false, dshMaxOutputTokens: 64000 });
  fs.writeFileSync(path.join(s.workspace, 'retry-allowed'), '');
  const retry = await a.call('job_retry', { ticket: id });
  assert.ok(!retry.isError, retry.content[0].text);
  const next = (await a.status(id)).retryTicket;
  assert.equal((await a.until(next)).status, 'done');
  assert.equal((await a.status(next)).engine, 'dsh');
  const calls = s.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].prompt, calls[1].prompt);
  assertHarnessRun(s, id, calls[0], 'high', true);
  assertHarnessRun(s, next, calls[1], 'high', true);
  assert.equal(read(s.file(next, 'task.json')).maxOutputTokens, 128000);
});

test('Harness 缺少 ACP 结束响应或进程异常退出均不算完成，缺 CLI 时不回退 OpenCode', windows, async (t) => {
  const s = harness(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'dsh' });
  for (const goal of ['模拟缺失', '异常退出']) {
    const state = await a.until(await submit(a, s, goal));
    assert.equal(state.status, 'failed');
    assert.doesNotMatch(state.summary || '', /SUCCESS/);
    assert.match(state.problem, /DeepSeek Harness/);
  }
  fs.unlinkSync(path.join(s.env.PATH.split(path.delimiter)[0], 'dsh.cmd'));
  const missing = await a.until(await submit(a, s, '无 CLI'));
  assert.equal(missing.status, 'startup_failed');
  assert.match(missing.problem, /未找到 DeepSeek Harness CLI/);
  assert.equal(s.calls().length, 2);
});

test('Harness 与 OpenCode 共用工作区排队，切换设置不改变在途任务，停止后让出名额', windows, async (t) => {
  const s = harness(t);
  const a = await s.start();
  const model = 'fake/a#high';
  await a.settings({ enabled: true, engine: 'dsh', model, dshEffort: 'off', dshTeam: false });
  const id = await submit(a, s, '等待停止');
  assert.equal((await a.until(id, 'running')).engine, 'dsh');
  await a.settings({ engine: 'opencode' });
  const next = await a.call('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
    plan: { goal: '检查配置', steps: ['检查当前状态'] } });
  const other = ticket(next);
  assert.equal((await a.until(other, 'queued')).engine, 'opencode');
  const task = read(s.file(other, 'task.json'));
  assert.equal(task.model, model);
  assert.equal(task.dshTeam, undefined);
  assert.equal(task.dshEffort, undefined);
  await a.settings({ engine: 'dsh', dshEffort: 'max', dshTeam: true });
  await a.stop(id);
  assert.equal((await a.until(id)).status, 'stopped');
  const after = await a.until(other);
  assert.equal(after.engine, 'opencode');
  assert.equal(after.status, 'done', after.problem);
  assert.equal(s.calls().length, 1);
  assertHarnessRun(s, id, s.calls()[0], 'off', false);
  const { args, model: actualModel } = read(path.join(s.workspace, 'calls.jsonl'));
  assert.deepEqual(args, ['acp']);
  assert.equal(actualModel, model);
  assert.ok(!args.includes('--patch'));
});
