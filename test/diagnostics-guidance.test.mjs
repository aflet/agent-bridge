import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { helpLinks } from '../src/help-links.mjs';

// Both probes capture promisify(execFile) at import. Replace only that capture
// in this test process, so even failure tests never start an installed CLI.
let responses, calls, selfCheck;
const execFile = childProcess.execFile;
try {
  childProcess.execFile = (file, args, options, callback) => {
    const type = args.includes('-Command') ? 'shell' : args.includes('-CliVersion') ? 'cli'
      : args.includes('-ListModels') ? 'models' : args.includes('--version') ? 'dsh' : 'unexpected';
    calls.push(type);
    const output = Array.isArray(responses[type]) ? responses[type].shift() : responses[type];
    if (typeof output === 'string') callback(null, { stdout: output });
    else callback(output || new Error('Unexpected command'));
  };
  syncBuiltinESMExports();
  ({ selfCheck } = await import('../src/diagnostics.mjs'));
} finally {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'diagnostics-'));
  const oldPath = process.env.PATH;
  process.env.PATH = root;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(root, { force: true, recursive: true });
  });
  calls = [];
  responses = { shell: '5.1', cli: '2.4.5', models: 'fake/a\nfake/a#max', dsh: '0.3.0-rc.2' };
  const manifest = path.join(root, 'plugin.json');
  const launcher = path.join(root, 'run.ps1');
  const worker = path.join(root, 'src', 'worker.mjs');
  const dataRoot = path.join(root, 'data');
  const workspace = path.join(root, '测试项目');
  const outputDirectory = path.join(workspace, '产物');
  const dsh = path.join(root, process.platform === 'win32' ? 'dsh.exe' : 'dsh');
  fs.mkdirSync(path.dirname(worker));
  fs.mkdirSync(workspace);
  for (const file of [launcher, worker, dsh]) fs.writeFileSync(file, 'fixture');
  fs.writeFileSync(manifest, '{"version":"1.0.0"}');
  const options = {
    launcher, worker, dataRoot, pluginVersion: '1.0.0', engine: 'opencode',
    selectedModel: () => 'fake/a#max', modelSchema: { safeParse: (id) => ({ success: id.includes('/') }) },
  };
  const check = async (extra = {}) => {
    calls.length = 0;
    const { checks } = await selfCheck({ ...options, ...extra });
    assert.ok(!calls.includes('unexpected'));
    assert.doesNotMatch(JSON.stringify(checks), /private-diagnostic/);
    for (const item of checks) {
      if (item.status !== 'ok') assert.ok(item.guide, item.id);
      if (item.link) assert.ok(Object.values(helpLinks).includes(item.link));
    }
    return Object.fromEntries(checks.map((item) => [item.id, item]));
  };
  return { check, root, manifest, launcher, dataRoot, dsh, project: { workspace, outputDirectory, model: '' } };
}

function failure(code) {
  return Object.assign(new Error('private-diagnostic'), { code, stderr: 'private-diagnostic' });
}

test('自检保留原有项目和全局检查项，仅探测所选引擎并说明未验证模型连接', async (t) => {
  const { check, project } = fixture(t);
  for (const engine of ['dsh', 'opencode']) {
    for (const scope of [undefined, project]) {
      const report = await check({ engine, project: scope });
      assert.equal(Object.keys(report).length, 6 + (scope ? 2 : 0));
      assert.deepEqual(calls, engine === 'dsh' ? ['shell', 'dsh'] : ['shell', 'cli', 'models']);
      assert.match((report.models || report.cli).message, /未验证模型连接/);
      for (const item of Object.values(report)) {
        if (item.id === 'credential') {
          assert.equal(item.status, 'warning');
          assert.match(item.message, /无法.*确认凭据/);
          continue;
        }
        if (item.id !== 'runtime' || process.platform === 'win32') assert.equal(item.status, 'ok', item.message);
      }
    }
  }
  assert.deepEqual(fs.readdirSync(project.workspace), []);
});

test('缺失、空文件、损坏清单或版本不一致时引导完整重装并保留数据', async (t) => {
  const { check, manifest, launcher, root } = fixture(t);
  const mismatch = (await check({ pluginVersion: '1.0.1' })).files;
  assert.equal(mismatch.status, 'warning');
  assert.match(mismatch.guide, /保留插件数据/);
  assert.deepEqual(mismatch.link, helpLinks.plugins);
  const bundle = path.join(root, 'bundle', 'worker.mjs');
  fs.mkdirSync(path.dirname(bundle));
  fs.writeFileSync(bundle, 'fixture');
  assert.match((await check({ worker: bundle })).files.message, /mcp_config\.json/);
  fs.writeFileSync(manifest, 'private-diagnostic');
  assert.match((await check()).files.message, /plugin\.json/);
  fs.writeFileSync(launcher, '');
  assert.match((await check()).files.message, /run\.ps1/);
  fs.unlinkSync(launcher);
  assert.equal((await check()).files.status, 'error');
});

test('磁盘满、读写权限不足、目录被文件占用的引导不同，写失败仍会清理探针', async (t) => {
  const { check, dataRoot, project } = fixture(t);
  fs.writeFileSync(project.outputDirectory, 'keep');
  const open = fsp.open;
  t.after(() => { fsp.open = open; syncBuiltinESMExports(); });
  fsp.open = async (file, ...rest) => {
    if (path.dirname(file) === project.workspace) throw failure('EACCES');
    const handle = await open(file, ...rest);
    if (path.dirname(file) === dataRoot) handle.writeFile = async () => { throw failure('ENOSPC'); };
    return handle;
  };
  syncBuiltinESMExports();
  const { data, workspace, output } = await check({ project });
  assert.match(data.guide, /磁盘.*配额/);
  assert.deepEqual(fs.readdirSync(dataRoot), []);
  assert.match(workspace.guide, /权限/);
  assert.equal(workspace.navigate, 'workspace');
  assert.match(output.message, /被文件占用/);
  assert.equal(output.navigate, 'output');
  assert.equal(fs.readFileSync(project.outputDirectory, 'utf8'), 'keep');
});

test('PowerShell、OpenCode 失败或超时只报告固定提示，跳过依赖项', async (t) => {
  const { check } = fixture(t);
  responses.shell = failure('ENOENT');
  const missing = await check();
  assert.deepEqual(calls, ['shell']);
  assert.equal(missing.shell.status, 'error');
  assert.deepEqual(missing.shell.link, helpLinks.powershell);
  assert.match(missing.shell.guide, /where\.exe powershell\.exe/);
  assert.equal(missing.cli.status, 'warning');
  assert.equal(missing.models.status, 'warning');
  responses.shell = failure('ETIMEDOUT');
  assert.match((await check()).shell.message, /超时/);
  responses.shell = '5.1';
  responses.cli = 'UNSUPPORTED_ACP';
  assert.match((await check()).cli.message, /acp/);
  responses.cli = failure('ENOENT');
  const cli = (await check()).cli;
  assert.match(cli.message, /PATH/);
  assert.deepEqual(cli.link, helpLinks.opencode);
  responses.cli = Object.assign(failure(1), { killed: true });
  assert.match((await check()).cli.message, /超时/);
  assert.deepEqual(calls, ['shell', 'cli', 'cli']);
});

test('OpenCode 冷启动只复查不完整的项目或超时的查询，使用第二份完整快照', async t => {
  const { check, project } = fixture(t);
  const valid = responses.models;
  responses.cli = [failure('ETIMEDOUT'), '2.4.5'];
  const ready = await check();
  assert.equal(ready.cli.status, 'ok');
  assert.equal(ready.cli.rechecked, true);
  assert.equal(ready.models.rechecked, undefined);
  assert.deepEqual(calls, ['shell', 'cli', 'cli', 'models']);
  responses.cli = '2.4.5';
  for (const first of ['', 'other/a#max', 'fake/a\nfake/a#low', failure('ETIMEDOUT')]) {
    responses.models = [first, valid];
    const report = await check();
    assert.equal(report.models.status, 'ok');
    assert.equal(report.models.rechecked, true);
    assert.deepEqual(calls, ['shell', 'cli', 'models', 'models']);
  }
  project.model = 'fake/a#max';
  responses.models = ['fake/a\nfake/a#low', 'other/a\nother/a#max'];
  const missing = (await check({ project })).models;
  assert.equal(missing.status, 'warning');
  assert.match(missing.message, /fake\/a 未在列表/);
  assert.equal(missing.rechecked, true);
  assert.deepEqual(calls, ['shell', 'cli', 'models', 'models']);
  responses.models = failure('ENOENT');
  assert.equal((await check()).models.rechecked, undefined);
  assert.deepEqual(calls, ['shell', 'cli', 'models']);
});

test('Harness 超时、缺少 dsh 或 Node 版本不足时给出明确的版本范围', async (t) => {
  const { check, dsh } = fixture(t);
  responses.dsh = Object.assign(failure(1), { killed: true });
  const timedOut = (await check({ engine: 'dsh' })).cli;
  assert.match(timedOut.message, /dsh --version.*超时/);
  assert.deepEqual(timedOut.link, helpLinks.harness);
  assert.match(timedOut.guide, /24\.22\.3.*24\.x.*26\.13\.1/);
  fs.unlinkSync(dsh);
  const missing = (await check({ engine: 'dsh' })).cli;
  assert.match(missing.message, /dsh --version.*PATH/);
  assert.deepEqual(calls, ['shell']);
  if (process.platform === 'win32') {
    const node = Object.getOwnPropertyDescriptor(process.versions, 'node');
    t.after(() => Object.defineProperty(process.versions, 'node', node));
    Object.defineProperty(process.versions, 'node', { value: '20.0.1' });
    const runtime = (await check({ engine: 'dsh' })).runtime;
    assert.match(runtime.message, /22.*20\.0\.1/);
    assert.deepEqual(runtime.link, helpLinks.node);
  }
});

test('区分供应商未列出模型、模型和等级失效、列表超时及输出过大', async (t) => {
  const { check } = fixture(t);
  for (const [output, status, message, link] of [
    ['', 'warning', /未列出模型/, helpLinks.providers],
    ['fake/b', 'warning', /fake\/a 未在列表/, helpLinks.models],
    ['fake/a\nfake/a#high', 'warning', /执行等级 max/, helpLinks.models],
    [failure('ETIMEDOUT'), 'error', /超时/, helpLinks.providers],
    [failure('ERR_CHILD_PROCESS_STDIO_MAXBUFFER'), 'error', /过大/, helpLinks.providers],
    [failure(1), 'error', /无法读取/, helpLinks.providers],
  ]) {
    responses.models = output;
    const item = (await check()).models;
    assert.equal(item.status, status);
    assert.match(item.message, message);
    assert.equal(item.navigate, 'models');
    assert.deepEqual(item.link, link);
  }
});
