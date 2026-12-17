import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { read, scenario, ticket } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const inherit = { paused: false, model: null, outputDirectory: null };

async function panel(client, name, args = {}) {
  const response = await client.call(name, { panel: client.panel, ...args });
  assert.ok(!response.isError, response.content[0].text);
  return response.structuredContent;
}

function project(client, workspace, overrides) {
  return panel(client, 'project', { workspace, action: overrides ? 'save' : 'read', overrides });
}

function assertHarness(settings, effort, team) {
  assert.equal(settings.dshEffort ?? null, effort);
  assert.equal(settings.dshTeam ?? null, team);
}

test('按引擎保存最大输出 Token，项目可独立覆盖、继承和清空，非法值不改变原配置', windows, async t => {
  const s = scenario(t);
  const a = await s.start();
  const save = changes => project(a, s.workspace, { ...inherit, ...changes });
  const initial = await panel(a, 'switch');
  assert.equal(initial.dshMaxOutputTokens, 128000);
  assert.equal(initial.opencodeMaxOutputTokens, 128000);
  await panel(a, 'switch', { dshMaxOutputTokens: 100000, dshEffort: 'max', model: 'fake/auto/flash#max' });
  await panel(a, 'switch', { opencodeMaxOutputTokens: 63000 });
  for (const value of [0, -1, 0.5, '128K', Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok((await a.settings({ dshMaxOutputTokens: value })).isError);
  }
  assert.equal((await save({ dshMaxOutputTokens: 71234 })).effective.maxOutputTokens, 63000);
  assert.equal((await save({ engine: 'dsh' })).effective.maxOutputTokens, 71234);
  assert.equal((await save({ dshMaxOutputTokens: null })).effective.maxOutputTokens, 100000);
  assert.equal((await save({ engine: null })).saved, false);
  await a.close();
  const b = await s.start();
  const global = await panel(b, 'switch');
  assert.equal(global.opencodeMaxOutputTokens, 63000);
  assert.equal(global.dshMaxOutputTokens, 100000);
  assert.equal(global.dshEffort, 'max');
  assert.equal(global.model, 'fake/auto/flash#max');
});

test('OpenCode 任务限制静态目录的输出，保留默认模型、较低上限与上下文', windows, async t => {
  const s = scenario(t);
  const config = { model: 'fake/auto/flash#max', providers: { fake: { models: {
    'auto/flash': { limit: { context: 1000000 } }, small: { limit: { output: 16000 } },
  } } } };
  s.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  const a = await s.start();
  await a.settings({ enabled: true, opencodeMaxOutputTokens: 98432 });
  const id = ticket(await a.delegate('按原要求执行'));
  assert.equal((await a.until(id, 'done')).maxOutputTokens, 98432);
  const call = read(path.join(s.workspace, 'calls.jsonl'));
  assert.equal(call.args.includes('--model'), false);
  assert.equal(call.configModel, config.model);
  assert.equal(call.maxOutputTokens, 98432);
  assert.deepEqual(call.flashLimit, { context: 1000000, output: 98432 });
  assert.deepEqual(call.smallLimit, { output: 16000 });
  assert.equal(call.guard, false);
});

test('旧设置默认使用 OpenCode，切换引擎和重连均保留原有模型、等级及产物目录', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const previous = { enabled: true, model: 'studio/auto/fast#max', outputDirectory: '文档' };
  assert.equal((await panel(a, 'switch', previous)).engine, 'opencode');
  assert.equal(fs.existsSync(path.join(s.data, 'engine.json')), false);
  await project(a, s.workspace, { ...inherit, model: 'studio/auto/fast#high' });
  await panel(a, 'switch', { engine: 'dsh' });
  await a.close();

  const b = await s.start();
  const global = await panel(b, 'switch');
  assert.equal(global.engine, 'dsh');
  assert.equal(global.model, previous.model);
  assertHarness(global, null, null);
  const saved = await project(b, s.workspace);
  assert.equal(saved.global.engine, 'dsh');
  assert.equal(saved.overrides.model, 'studio/auto/fast#high');
  assertHarness(saved.effective, null, null);
  assert.equal(saved.effective.enabled, true);
  assert.equal(saved.effective.engine, 'dsh');
  assert.equal(saved.effective.model, '');
  assert.equal(saved.effective.outputDirectory, '文档');
  await panel(b, 'switch', { engine: 'opencode' });
  assert.equal((await project(b, s.workspace)).effective.model, 'studio/auto/fast#high');
  assert.deepEqual((await project(b, s.newWorkspace())).effective, { ...previous, engine: 'opencode', maxOutputTokens: 128000 });
  assert.deepEqual(s.jobs(), []);
});

test('Harness 全局等级与团队开关可独立保存、跨会话恢复和还原默认，切换引擎保留各自选择', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const model = 'studio/auto/flash#max';
  await panel(a, 'switch', { enabled: true, engine: 'dsh', model });
  assertHarness(await panel(a, 'switch', { dshEffort: 'off' }), 'off', null);
  assertHarness(await panel(a, 'switch', { dshTeam: false }), 'off', false);
  assertHarness(await panel(a, 'switch', { dshEffort: 'high' }), 'high', false);
  await panel(a, 'switch', { engine: 'opencode' });
  const { effective } = await project(a, s.workspace);
  assert.equal(effective.model, model);
  assert.equal(effective.dshEffort, undefined);
  assert.equal(effective.dshTeam, undefined);
  await a.close();

  const b = await s.start();
  const restored = await panel(b, 'switch', { engine: 'dsh' });
  assert.equal(restored.model, model);
  assertHarness(restored, 'high', false);
  assertHarness(await panel(b, 'switch', { dshTeam: true }), 'high', true);
  assertHarness(await panel(b, 'switch', { dshEffort: null }), null, true);
  assertHarness(await panel(b, 'switch', { dshTeam: null }), null, null);
  assertHarness((await project(b, s.workspace)).effective, null, null);
  assert.deepEqual(s.jobs(), []);
});

test('Harness 项目独立覆盖等级或团队，旧面板不覆盖，显式 null 逐项恢复继承', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const save = (changes) => project(a, s.workspace, { ...inherit, ...changes });
  await panel(a, 'switch', { engine: 'dsh', dshEffort: 'low', dshTeam: true });
  const initial = await save({ dshTeam: false });
  assert.equal(initial.saved, true);
  assertHarness(initial.global, 'low', true);
  assertHarness(initial.overrides, null, false);
  assertHarness(initial.effective, 'low', false);
  assertHarness((await save({ dshEffort: 'max' })).effective, 'max', false);
  const paused = await save({ paused: true });
  assertHarness(paused.overrides, 'max', false);
  await panel(a, 'switch', { dshEffort: 'high' });
  assertHarness((await project(a, s.newWorkspace())).effective, 'high', true);
  const open = await save({ engine: 'opencode' });
  assert.equal(open.effective.dshEffort, undefined);
  assert.equal(open.effective.dshTeam, undefined);
  assertHarness(open.overrides, 'max', false);
  assertHarness((await save({ engine: null, dshTeam: null })).effective, 'max', true);
  const cleared = await save({ dshEffort: null });
  assert.equal(cleared.saved, false);
  assertHarness(cleared.effective, 'high', true);
  await save({ dshEffort: 'off', dshTeam: false });
  const reset = await panel(a, 'project', { workspace: s.workspace, action: 'reset' });
  assert.equal(reset.saved, false);
  assertHarness(reset.effective, 'high', true);
});

test('项目可单独指定引擎，旧面板保存不覆盖新字段，显式继承和重置清除项目引擎', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const verifier = { command: 'npm test', timeoutSeconds: 25 };
  await panel(a, 'switch', { enabled: true, engine: 'dsh', model: 'fake/a#high' });
  const own = await project(a, s.workspace, { ...inherit, engine: 'opencode' });
  assert.equal(own.saved, true);
  assert.equal(own.effective.engine, 'opencode');
  assert.equal(own.effective.model, 'fake/a#high');
  const other = s.newWorkspace();
  assert.equal((await project(a, other)).effective.engine, 'dsh');
  await project(a, s.workspace, { ...inherit, verifier });
  const paused = await project(a, s.workspace, { ...inherit, paused: true });
  assert.equal(paused.effective.enabled, false);
  assert.equal(paused.effective.engine, 'opencode');
  assert.deepEqual(paused.effective.verifier, verifier);
  const restored = await project(a, s.workspace, { ...inherit, engine: null, verifier: null });
  assert.equal(restored.saved, false);
  assert.equal(restored.effective.engine, 'dsh');
  await panel(a, 'switch', { engine: 'opencode' });
  const dsh = await project(a, s.workspace, { ...inherit, engine: 'dsh' });
  assert.equal(dsh.effective.engine, 'dsh');
  assert.equal(dsh.effective.model, '');
  const reset = await panel(a, 'project', { workspace: s.workspace, action: 'reset' });
  assert.equal(reset.saved, false);
  assert.equal(reset.effective.engine, 'opencode');
  assert.equal(reset.effective.model, 'fake/a#high');
});

test('无效引擎、Harness 选项和无效面板均不能修改配置', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await panel(a, 'switch', { engine: 'dsh', dshEffort: 'low', dshTeam: false });
  for (const invalid of [{ engine: 'custom' }, { dshEffort: 'medium' }, { dshTeam: 'false' }, { dshTeam: 'required' }]) {
    assert.equal((await a.settings(invalid)).isError, true);
    const result = await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'save',
      overrides: { ...inherit, ...invalid } });
    assert.equal(result.isError, true);
  }
  assert.equal((await a.settings({ panel: randomUUID(), engine: 'opencode' })).isError, true);
  const state = await project(a, s.workspace);
  assert.equal(state.saved, false);
  assert.equal(state.effective.engine, 'dsh');
  assertHarness(state.effective, 'low', false);
});

test('环境自检只探测所选引擎，Harness 不读取 OpenCode 模型也不执行任务', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const bin = s.env.PATH.split(path.delimiter)[0];
  const dsh = path.join(bin, 'dsh.cmd');
  const calls = path.join(bin, 'dsh-calls');
  const opencode = path.join(bin, 'opencode.cmd');
  fs.writeFileSync(opencode, '@echo off\r\n>>"%~dp0opencode-calls" echo %1\r\n' +
    'if "%1"=="--version" echo 2.4.5\r\nif "%1"=="acp" echo opencode acp\r\nif "%1"=="models" echo fake/a\r\nexit /b 0\r\n');
  await panel(a, 'switch', { engine: 'dsh', model: 'fake/a' });
  const missing = await panel(a, 'self_check');
  assert.equal(missing.engine, 'dsh');
  assert.equal(missing.checks.find((item) => item.id === 'cli').status, 'error');
  assert.match(missing.checks.find((item) => item.id === 'cli').message, /dsh --version/);
  fs.writeFileSync(dsh, '@echo off\r\n>>"%~dp0dsh-calls" echo %*\r\necho 1.2.3\r\n');
  await panel(a, 'switch', { dshTeam: true, dshEffort: 'max' });
  await project(a, s.workspace, { ...inherit, dshTeam: false });
  const report = await panel(a, 'self_check', { workspace: s.workspace });
  const cli = report.checks.find((item) => item.id === 'cli');
  assert.equal(report.engine, 'dsh');
  assert.equal(report.project.model, '');
  assert.equal(cli.status, 'ok', cli.message);
  assert.match(cli.title, /DeepSeek Harness/);
  assert.match(cli.message, /1\.2\.3/);
  assertHarness(report.project, 'max', false);
  assert.match(cli.message, /推理 Max · 团队关闭/);
  assert.doesNotMatch(JSON.stringify(report), /fake\/a|OpenCode CLI/);
  assert.equal(fs.existsSync(path.join(bin, 'opencode-calls')), false);
  await project(a, s.workspace, { ...inherit, engine: 'opencode' });
  const override = await panel(a, 'self_check', { workspace: s.workspace });
  assert.equal(override.engine, 'opencode');
  assert.equal(override.checks.find((item) => item.id === 'models').status, 'ok', JSON.stringify(override.checks));
  assert.match(fs.readFileSync(path.join(bin, 'opencode-calls'), 'utf8'), /models/);
  assert.equal(report.checks.find((item) => item.id === 'credential').status, 'warning');
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/), ['--version', '--profile acp --dump-config']);
  assert.deepEqual(s.jobs(), []);
  assert.deepEqual(fs.readdirSync(s.workspace), []);
});
