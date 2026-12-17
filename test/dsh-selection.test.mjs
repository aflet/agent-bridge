import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { read, scenario, ticket } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
const globalModel = 'magpie/auto/a';
const projectModel = 'magpie/auto/b';
const openModel = 'fake/a#high';

async function panel(client, name, fields = {}) {
  const response = await client.call(name, { panel: client.panel, ...fields });
  assert.ok(!response.isError, response.content[0].text);
  return response.structuredContent;
}

function project(client, workspace, changes) {
  return panel(client, 'project', { workspace, action: changes ? 'save' : 'read',
    overrides: changes && { paused: false, model: null, outputDirectory: null, ...changes } });
}

function profile(models = ['a', 'b']) {
  return JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'magpie', model: 'auto/a' } },
    { id: 'credentials', disabled: true },
    { id: 'agent-team', config: { maxTasks: 13 } },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {
      magpie: { apiKeyEnv: 'FIXTURE_PROVIDER_CREDENTIAL', models: models.map((id) => ({ id: 'auto/' + id, name: id.toUpperCase() })) },
    } } },
  ]);
}

// Serve local catalogs from the fake CLI while reusing the existing task fixture.
function engines(t, options) {
  const s = scenario(t, options);
  const bin = s.env.PATH.split(path.delimiter)[0];
  s.env.DSH_HOME = path.join(s.data, 'test-home');
  s.env.FIXTURE_PROVIDER_CREDENTIAL = 'fixture-only';
  const script = fileURLToPath(new URL('./fixtures/harness.cjs', import.meta.url));
  const local = randomUUID() + '.json';
  fs.writeFileSync(path.join(bin, 'dsh.cmd'), [
    '@echo off',
    'if "%1"=="--version" (echo 0.3.0-rc.2 & exit /b 0)',
    'if "%3"=="--dump-config" goto dump',
    '"' + process.execPath + '" "' + script + '" %*',
    'exit /b %ERRORLEVEL%',
    ':dump',
    '>>"%~dp0reads" echo inspect',
    'if exist "' + local + '" (type "' + local + '") else (type "%~dp0profile.json")',
    'exit /b 0',
  ].join('\r\n'));
  fs.writeFileSync(path.join(bin, 'profile.json'), profile());
  s.localProfile = (content) => fs.writeFileSync(path.join(s.workspace, local), content);
  s.reads = () => fs.readFileSync(path.join(bin, 'reads'), 'utf8').trim().split(/\r?\n/).length;
  return s;
}

test('Harness 模型单独保存，旧面板写入保留模型，项目继承、清空和引擎切换互不覆盖', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await panel(a, 'switch', { enabled: true, engine: 'dsh', model: openModel, dshModel: globalModel, dshTeam: true });
  const saved = await project(a, s.workspace, { dshModel: projectModel });
  assert.equal(saved.saved, true);
  assert.equal(saved.effective.dshModel, projectModel);
  assert.equal(saved.effective.model, '');
  assert.equal((await project(a, s.newWorkspace())).effective.dshModel, globalModel);
  await project(a, s.workspace, { dshTeam: false });
  await panel(a, 'switch', { dshEffort: 'max' });
  await a.close();
  const b = await s.start();
  const result = await project(b, s.workspace);
  assert.equal(result.global.dshModel, globalModel);
  assert.equal(result.effective.dshModel, projectModel);
  assert.equal(result.effective.dshTeam, false);
  assert.equal(result.effective.dshEffort, 'max');
  const open = await project(b, s.workspace, { engine: 'opencode' });
  assert.equal(open.overrides.dshModel, projectModel);
  assert.equal(open.effective.dshModel, undefined);
  assert.equal(open.effective.model, openModel);
  for (const dshModel of ['invalid', '/a', 'magpie/', '  magpie/a', 'magpie/a#high', 'magpie/a\n', 1]) {
    assert.equal((await b.settings({ dshModel })).isError, true);
    const attempt = await b.call('project', { panel: b.panel, workspace: s.workspace, action: 'save',
      overrides: { ...open.overrides, dshModel } });
    assert.equal(attempt.isError, true);
  }
  assert.deepEqual(await project(b, s.workspace), open);
  for (const clear of ['', null]) {
    await panel(b, 'switch', { dshModel: globalModel });
    await project(b, s.workspace, { engine: null, dshTeam: null, dshModel: projectModel });
    const inherited = await project(b, s.workspace, { dshModel: clear });
    assert.equal(inherited.saved, false);
    assert.equal(inherited.effective.dshModel, globalModel);
    const cleared = await panel(b, 'switch', { dshModel: clear });
    assert.equal(cleared.dshModel, undefined);
    assert.equal(cleared.model, openModel);
    assert.equal(cleared.dshEffort, 'max');
    assert.equal(cleared.dshTeam, true);
    assert.equal((await project(b, s.workspace)).effective.dshModel, undefined);
  }
  assert.deepEqual(s.jobs(), []);
});

test('模型列表按引擎和工作区缓存，手动刷新，空列表和失败不污染缓存', windows, async (t) => {
  const s = engines(t);
  const a = await s.start();
  await panel(a, 'switch', { engine: 'dsh' });
  const list = (options = {}) => panel(a, 'list_models', { engine: 'dsh', ...options });
  const workspace = s.workspace;
  const first = await list();
  assert.deepEqual(first, { models: [globalModel, projectModel], defaultModel: globalModel,
    names: { [globalModel]: 'A', [projectModel]: 'B' } });
  assert.deepEqual((await panel(a, 'list_models')).models, ['fake/a', 'fake/b']);
  s.localProfile(profile(['a']));
  const [one, other] = await Promise.all([list({ workspace }), list({ workspace })]);
  assert.deepEqual(one, other);
  assert.deepEqual(one.models, [globalModel]);
  assert.equal(s.reads(), 2);
  s.localProfile(profile(['b']).replace('"maxTasks":13', '"maxTasks":13,"defaultEnabled":true'));
  assert.deepEqual(await list({ workspace }), one);
  const refreshed = await list({ workspace, refresh: true });
  assert.deepEqual(refreshed.models, [projectModel]);
  assert.equal(refreshed.defaultTeam, true);
  assert.deepEqual(await list(), first);
  s.localProfile('BROKEN_FIXTURE');
  const failure = await a.call('list_models', { panel: a.panel, engine: 'dsh', workspace, refresh: true });
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /DeepSeek Harness/);
  assert.doesNotMatch(JSON.stringify(failure), /BROKEN_FIXTURE/);
  s.localProfile('[]');
  assert.deepEqual((await list({ workspace })).models, []);
  s.localProfile(profile(['a']));
  assert.deepEqual(await list({ workspace }), one);
  assert.equal(s.reads(), 6);
  assert.deepEqual(s.jobs(), []);
});

test('Harness 路径恢复后立即丢弃旧 CLI 的模型缓存', windows, async (t) => {
  const s = engines(t, { omitCLI: true });
  s.env.APPDATA = path.join(s.data, 'fixture-app');
  const available = path.join(s.env.APPDATA, 'npm');
  const cli = path.join(s.env.PATH.split(path.delimiter)[0], 'dsh.cmd');
  fs.mkdirSync(available, { recursive: true });
  fs.copyFileSync(cli, path.join(available, 'dsh.cmd'));
  fs.writeFileSync(path.join(available, 'profile.json'), profile(['b']));
  const a = await s.start();
  await panel(a, 'switch', { engine: 'dsh' });
  const list = async () => (await panel(a, 'list_models', { engine: 'dsh' })).models;
  assert.deepEqual(await list(), [globalModel, projectModel]);
  fs.unlinkSync(cli);
  const report = await panel(a, 'self_check');
  const { repair } = report.checks.find((row) => row.id === 'cli');
  assert.ok(repair?.detail.includes(available));
  const result = await panel(a, 'repair', { token: repair.token, confirm: true });
  assert.equal(result.ok, true);
  assert.deepEqual(await list(), [projectModel]);
  assert.deepEqual(s.jobs(), []);
});

test('Harness 自检直接检查项目所选模型，跳过列表缓存，模型失效不误报缺少凭据', windows, async (t) => {
  const s = engines(t, { omitCLI: true });
  const a = await s.start();
  const workspace = s.workspace;
  await panel(a, 'switch', { engine: 'dsh', dshModel: globalModel, dshEffort: 'max', dshTeam: true });
  await project(a, workspace, { dshModel: projectModel, dshTeam: false });
  const catalog = await panel(a, 'list_models', { workspace, engine: 'dsh' });
  assert.ok(catalog.models.includes(projectModel));
  const row = (report, id) => report.checks.find((item) => item.id === id);
  const global = await panel(a, 'self_check');
  assert.ok(row(global, 'credential').message.startsWith(globalModel));
  const selected = await panel(a, 'self_check', { workspace });
  assert.equal(selected.project.dshModel, projectModel);
  assert.match(row(selected, 'cli').message, /magpie\/auto\/b · 推理 Max · 团队关闭/);
  assert.equal(row(selected, 'credential').status, 'ok');
  assert.ok(row(selected, 'credential').message.startsWith(projectModel));
  assert.doesNotMatch(JSON.stringify(selected), /FIXTURE_PROVIDER_CREDENTIAL|fixture-only/);
  s.localProfile(profile(['a']));
  await panel(a, 'switch', { language: 'en' });
  const missing = await panel(a, 'self_check', { workspace });
  assert.equal(row(missing, 'credential'), undefined);
  assert.match(row(missing, 'cli').message, /magpie\/auto\/b · Effort Max · Team off/);
  const issue = row(missing, 'models');
  assert.equal(issue.status, 'error');
  assert.equal(issue.navigate, 'models');
  assert.match(issue.message, /Harness model.*missing/);
  assert.doesNotMatch(issue.guide, /OpenCode|MISSING_CREDENTIAL|API_KEY|\p{Script=Han}/u);
  s.localProfile('BROKEN_FIXTURE');
  const unreadable = await panel(a, 'self_check', { workspace });
  assert.match(row(unreadable, 'models').message, /Could not check the selected Harness model/);
  assert.doesNotMatch(JSON.stringify(unreadable), /BROKEN_FIXTURE/);
  assert.equal(s.reads(), 5);
  assert.deepEqual(s.jobs(), []);
});

test('Harness 模型、等级与团队开关共同进入任务快照、执行补丁、卡片和历史，同引擎重试沿用快照', windows, async (t) => {
  const s = engines(t, { omitCLI: true });
  const a = await s.start();
  await panel(a, 'switch', { enabled: true, model: openModel, dshModel: globalModel, dshEffort: 'max', dshTeam: true });
  await project(a, s.workspace, { engine: 'dsh', dshModel: projectModel, dshTeam: false });
  const request = { workspace: s.workspace, requestId: randomUUID(), plan: { goal: '首次失败', steps: ['保留原方案'] } };
  const first = ticket(await a.call('execute_plan', request));
  assert.equal((await a.until(first)).status, 'failed');
  await panel(a, 'project', { action: 'reset', workspace: s.workspace });
  await panel(a, 'switch', { dshEffort: 'off' });
  assert.equal(ticket(await a.call('execute_plan', request)), first);
  fs.writeFileSync(path.join(s.workspace, 'retry-allowed'), '');
  const next = (await a.call('job_retry', { ticket: first })).structuredContent.ticket;
  assert.equal((await a.until(next)).status, 'done');
  const calls = fs.readFileSync(path.join(s.workspace, 'harness.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.controls.model, JSON.stringify(['magpie', 'auto/b']));
    const rows = call.patches.flatMap((text) => parse(text));
    const config = (id) => rows.find((row) => row.id === id).config;
    assert.deepEqual(config('agent-default-model'), { provider: 'magpie', model: 'auto/b', reasoningEffort: 'max' });
    assert.equal(config('agent-team').defaultEnabled, false);
    assert.doesNotMatch(JSON.stringify(call), /fake\/a|fixture-only/);
  }
  const { items } = await panel(a, 'history');
  assert.equal(items.length, 2);
  for (const id of [first, next]) {
    const task = read(s.file(id, 'task.json'));
    assert.equal(task.model, undefined);
    assert.equal(task.dshModel, projectModel);
    assert.equal((await a.status(id)).dshModel, projectModel);
    assert.equal(items.find((item) => item.ticket === id).dshModel, projectModel);
  }
  assert.equal((await panel(a, 'switch')).dshModel, globalModel);
  assert.equal(s.reads(), 2);
});

test('切换引擎重试使用当前项目的目标模型，OpenCode 不带入 Harness 设置', windows, async (t) => {
  const s = engines(t);
  const a = await s.start();
  await panel(a, 'switch', { enabled: true, model: openModel, dshModel: globalModel });
  await project(a, s.workspace, { dshModel: projectModel });
  const first = ticket(await a.delegate('fail-once'));
  assert.equal((await a.until(first)).status, 'failed');
  const open = read(s.file(first, 'task.json'));
  assert.equal(open.model, openModel);
  assert.equal(open.dshModel, undefined);
  const result = await a.call('job_retry', { ticket: first, engine: 'dsh' });
  const next = result.structuredContent.ticket;
  assert.equal((await a.until(next)).status, 'done');
  const dsh = read(s.file(next, 'task.json'));
  assert.equal(dsh.dshModel, projectModel);
  assert.equal(dsh.model, undefined);
  assert.equal((await panel(a, 'switch')).engine, 'opencode');
  assert.equal(s.reads(), 1);
});

test('已选模型从配置移除后不自动回退，手动改用 OpenCode 重试不携带 Harness 模型', windows, async (t) => {
  const s = engines(t);
  const a = await s.start();
  await panel(a, 'switch', { enabled: true, engine: 'dsh', model: openModel, dshModel: projectModel });
  const cached = await panel(a, 'list_models', { engine: 'dsh', workspace: s.workspace });
  assert.ok(cached.models.includes(projectModel));
  s.localProfile(profile(['a']));
  const first = ticket(await a.call('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
    plan: { goal: '项目模型已移除', steps: ['按原计划实施'] } }));
  const failed = await a.until(first);
  assert.equal(failed.status, 'startup_failed');
  assert.match(failed.problem, /所选 Harness 模型不在/);
  assert.equal(failed.dshModel, projectModel);
  assert.equal(fs.existsSync(path.join(s.workspace, 'harness.jsonl')), false);
  assert.equal(fs.existsSync(path.join(s.workspace, 'calls.jsonl')), false);
  const retry = await a.call('job_retry', { ticket: first, engine: 'opencode' });
  const next = retry.structuredContent.ticket;
  assert.equal((await a.until(next)).status, 'done');
  const copy = read(s.file(next, 'task.json'));
  assert.equal(copy.model, openModel);
  assert.equal(copy.dshModel, undefined);
  assert.equal((await panel(a, 'switch')).dshModel, projectModel);
  assert.equal(s.reads(), 2);
});

test('兼容旧委托的按模型去重规则，切换 OpenCode 模型不影响 Harness 委托', windows, async (t) => {
  const s = engines(t, { omitCLI: true });
  const a = await s.start();
  await panel(a, 'switch', { enabled: true, engine: 'dsh', dshModel: globalModel });
  const request = randomUUID();
  const delegate = async () => ticket(await a.delegate('执行一次', request));
  const first = await delegate();
  assert.equal((await a.until(first)).status, 'done');
  await panel(a, 'switch', { model: openModel });
  assert.equal(await delegate(), first);
  await panel(a, 'switch', { dshModel: projectModel });
  const second = await delegate();
  assert.notEqual(second, first);
  assert.equal((await a.until(second)).status, 'done');
  assert.equal((await a.status(first)).dshModel, globalModel);
  assert.equal((await a.status(second)).dshModel, projectModel);
  assert.equal(s.reads(), 2);
});
