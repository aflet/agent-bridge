import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scenario } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
const request = (client, name, fields = {}) => client.call(name, { panel: client.panel, ...fields });
async function checked(client, fields = {}) {
  const result = await request(client, 'self_check', fields);
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}

test('MCP 宿主未提供 PATHEXT 时仍能读取 OpenCode 版本和模型，无需重新安装', windows, async (t) => {
  const s = scenario(t);
  delete s.env.PATHEXT;
  delete s.env.ComSpec;
  const shim = path.join(s.env.PATH.split(path.delimiter)[0], 'opencode.cmd');
  const original = fs.readFileSync(shim, 'utf8');
  fs.writeFileSync(shim, '@echo off\r\nif not defined PATHEXT exit /b 19\r\n' +
    'if /I "%PATHEXT:.EXE=%"=="%PATHEXT%" exit /b 20\r\n' +
    'if /I "%PATHEXT:.CMD=%"=="%PATHEXT%" exit /b 21\r\n' + original);
  const client = await s.start();
  const report = await checked(client);
  for (const id of ['cli', 'models']) {
    const item = report.checks.find((row) => row.id === id);
    assert.equal(item.status, 'ok', item.message);
    assert.equal(item.repair, undefined);
  }
  assert.deepEqual(s.jobs(), []);
});

test('自检能解释无效路径和损坏配置，不泄露内容、不改文件、不退回全局修复', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const file = path.join(s.workspace, 'file.txt');
  fs.writeFileSync(file, 'unchanged');
  for (const workspace of ['relative', file, path.join(s.workspace, 'missing')]) {
    const report = await checked(a, { workspace });
    assert.equal(report.checks[0].id, 'workspace');
    assert.equal(report.checks[0].navigate, 'workspace');
    assert.equal(report.checks[0].repair, undefined);
  }
  assert.deepEqual(fs.readdirSync(s.workspace), ['file.txt']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'unchanged');
  for (const name of ['harness.json', 'model.json', 'engine.json', 'preferences.json', 'output-directory.json']) {
    const config = path.join(s.data, name);
    fs.writeFileSync(config, '{PRIVATE');
    const report = await checked(a);
    assert.equal(report.checks[0].id, 'settings');
    assert.ok(report.checks[0].message.includes(name));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
    assert.equal(fs.readFileSync(config, 'utf8'), '{PRIVATE');
    fs.unlinkSync(config);
  }
  assert.deepEqual(s.jobs(), []);
});

test('确认后仅在插件找回 Harness，切换引擎、范围、面板、重复确认都不能重放', windows, async (t) => {
  const s = scenario(t);
  const app = path.join(s.data, '本地应用');
  s.env.APPDATA = app;
  const bin = path.join(app, 'npm');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'dsh.cmd'), '@echo off\r\nif not "%1"=="--version" exit /b 1\r\necho 0.3.0-rc.2\r\n');
  const initial = { enabled: true, model: 'fake/a#high', dshEffort: 'max', dshTeam: true };
  const a = await s.start();
  await a.settings(initial);
  const workspace = s.workspace;
  const overrides = { paused: false, engine: 'dsh', model: null, outputDirectory: null, dshTeam: false };
  const set = (engine) => request(a, 'project', { workspace, action: 'save', overrides: { ...overrides, engine } });
  await set('dsh');
  const plan = async () => {
    const report = await checked(a, { workspace });
    const item = report.checks.find((row) => row.id === 'cli');
    assert.equal(item.status, 'error');
    assert.ok(item.repair?.token, JSON.stringify(item));
    assert.ok(item.repair.detail.includes('dsh') || item.repair.detail.includes('Harness'));
    return { workspace, token: item.repair.token, confirm: true };
  };
  const first = await plan();
  const secondPanel = (await a.call('open_panel'))._meta.opencodePanel;
  for (const fields of [{ panel: randomUUID() }, { panel: secondPanel }, { confirm: false }, { confirm: undefined }, { token: randomUUID() }]) {
    assert.ok((await request(a, 'repair', { ...first, ...fields })).isError);
  }
  assert.ok((await request(a, 'repair', { ...first, workspace: undefined })).isError);
  const old = await plan();
  await set('opencode');
  assert.ok((await request(a, 'repair', old)).isError);
  await set('dsh');
  const next = await plan();
  const result = await request(a, 'repair', next);
  assert.equal(result.structuredContent?.ok, true, result.content[0].text);
  assert.equal(result.structuredContent.report.project.dshTeam, false);
  // The recovered executable supports --version only. Installation and
  // undetermined credentials must have separate outcomes.
  assert.equal(result.structuredContent.report.checks.find((row) => row.id === 'credential').status, 'warning');
  assert.ok(result.structuredContent.report.checks.filter((row) => row.id !== 'credential').every((row) => row.status === 'ok'));
  assert.ok((await request(a, 'repair', next)).isError);
  await a.close();
  const b = await s.start();
  const report = await checked(b, { workspace });
  assert.equal(report.engine, 'dsh');
  assert.equal(report.checks.find((row) => row.id === 'cli').status, 'ok');
  const current = (await b.settings()).structuredContent;
  assert.equal(current.engine, 'opencode');
  for (const [name, value] of Object.entries(initial)) assert.equal(current[name], value);
  assert.deepEqual(s.jobs(), []);
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test('缺失 PowerShell 时恢复系统路径，旧 OpenCode 不支持独立任务时仅找回兼容的副本', windows, async (t) => {
  const s = scenario(t);
  const bin = s.env.PATH.split(path.delimiter)[0];
  s.env.PATH = s.env.PATH.split(path.delimiter).filter((p) => !p.includes('PowerShell')).join(path.delimiter);
  const location = path.join(s.data, 'installed');
  s.env.APPDATA = location;
  const available = path.join(location, 'npm');
  fs.mkdirSync(available, { recursive: true });
  const stub = (version, help) => '@echo off\r\n' +
    'if "%1"=="--version" echo ' + version + '\r\n' +
    'if "%1 %2"=="run --help" echo ' + help + '\r\n' +
    'if "%1"=="models" echo fake/a\r\nexit /b 0\r\n';
  const legacy = stub('1.19.6', '--file');
  fs.writeFileSync(path.join(bin, 'opencode.cmd'), legacy);
  fs.writeFileSync(path.join(available, 'opencode.cmd'), stub('2.5.1', '--standalone'));
  const a = await s.start();
  const first = await checked(a);
  const byId = (report, name) => report.checks.find((item) => item.id === name);
  assert.equal(byId(first, 'shell').status, 'error');
  assert.equal(byId(first, 'cli').repair, undefined);
  const fix = async (report, name) => {
    const { token } = byId(report, name).repair;
    const response = await request(a, 'repair', { token, confirm: true });
    assert.ok(response.structuredContent?.ok, response.content[0].text);
    return response.structuredContent.report;
  };
  const next = await fix(first, 'shell');
  assert.equal(byId(next, 'shell').status, 'ok');
  assert.match(byId(next, 'cli').message, /--standalone/);
  const last = await fix(next, 'cli');
  assert.match(byId(last, 'cli').message, /2\.5\.1/);
  assert.equal(byId(last, 'models').status, 'ok');
  assert.equal(fs.readFileSync(path.join(bin, 'opencode.cmd'), 'utf8'), legacy);
  assert.deepEqual(s.jobs(), []);
});
