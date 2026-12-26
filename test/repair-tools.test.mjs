import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRepairTools } from '../src/repair-tools.mjs';

function put(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-repair-'));
  t.after(() => {
    assert.equal(path.dirname(home), os.tmpdir());
    assert.match(path.basename(home), /^executor-repair-/);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dataRoot = path.join(home, 'plugin');
  fs.mkdirSync(dataRoot);
  const env = {
    Path: path.join(home, 'previous'), SystemRoot: path.join(home, 'Windows'), USERPROFILE: home,
    APPDATA: path.join(home, '用户 & npm'), ProgramFiles: path.join(home, 'Programs'),
  };
  const nodePath = path.join(env.ProgramFiles, 'nodejs', 'node.exe');
  const npm = path.join(path.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const ps = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const calls = [];
  const state = { node: 'v24.22.3', userPath: '', broken: [], legacy: [] };
  const run = async (exe, args, options) => {
    const target = options.env.EXECUTOR_REPAIR_CLI || exe;
    calls.push({ exe, args, options, target });
    if (args.includes('install')) return state.install(options.cwd);
    if (state.broken.includes(target)) throw new Error('private-stderr');
    if (target === ps) return { stdout: args.at(-1).includes('GetEnvironmentVariable') ? state.userPath : '5.1.123.0' };
    if (target === nodePath) return { stdout: state.node };
    if (args.at(-1).includes('--help')) return { stdout: state.legacy.includes(target) ? 'old' : '  acp Help' };
    if (target.endsWith('dsh.cmd') || target.endsWith('dsh.exe')) return { stdout: 'dsh 0.3.0-rc.2' };
    if (target.includes('opencode')) return { stdout: 'opencode v2.5.1' };
    throw new Error('Unexpected command');
  };
  function runtime() {
    put(nodePath);
    put(npm);
  }
  const tools = (overrides = {}) => createRepairTools({ env, dataRoot, nodePath, run,
    platform: 'win32', arch: 'x64', ...overrides });
  return { home, dataRoot, env, ps, nodePath, npm, calls, state, runtime, tools };
}

test('从 npm 目录恢复可用 CLI，跳过已损坏的副本，不接受伪造或重复方案', async (t) => {
  const { env, state, tools, calls, dataRoot } = fixture(t);
  const previous = env.Path;
  state.broken.push(put(path.join(env.USERPROFILE, '.opencode', 'bin', 'opencode.exe')));
  state.legacy.push(put(path.join(env.USERPROFILE, '.local', 'bin', 'opencode.exe')));
  const cli = put(path.join(env.APPDATA, 'npm', 'opencode.cmd'));
  const manager = tools();
  const plan = await manager.plan('opencode', 'cli');
  assert.equal(plan.kind, 'path');
  assert.match(plan.detail, /2\.5\.1/);
  assert.ok(plan.detail.includes(cli));
  assert.deepEqual(fs.readdirSync(dataRoot), []);
  assert.equal(env.Path, previous);
  assert.equal((await manager.apply({ ...plan, dir: previous })).ok, false);
  const stages = [];
  assert.equal((await manager.apply(plan, stage => stages.push(stage))).ok, true);
  assert.deepEqual(stages, ['verifying', 'restoring']);
  assert.equal((await manager.apply(plan)).ok, false);
  const cmd = calls.find((call) => call.target === cli);
  assert.equal(cmd.exe, path.join(env.SystemRoot, 'System32', 'cmd.exe'));
  assert.ok(!cmd.args.join(' ').includes(env.APPDATA));
  assert.equal(cmd.options.windowsVerbatimArguments, true);
  assert.deepEqual(env.Path.split(path.delimiter), [path.dirname(cli), previous]);
  assert.equal(env.PATH, undefined);
  const before = calls.length;
  const fresh = { ...env, Path: previous };
  const reopened = tools({ env: fresh });
  reopened.restore();
  reopened.restore();
  assert.equal(fresh.Path, env.Path);
  assert.equal(calls.length, before);
  fs.unlinkSync(cli);
  reopened.restore();
  assert.equal(fresh.Path, previous);
});

test('只从 Windows 系统目录找回 PowerShell，用户 PATH 可以提供独立 CLI', async (t) => {
  const { home, env, ps, tools, calls, state } = fixture(t);
  const original = { ...env };
  put(path.join(env.Path, 'powershell.exe'));
  const manager = tools();
  assert.equal((await manager.plan('opencode', 'shell')).kind, 'guide');
  assert.equal(calls.length, 0);
  put(ps);
  const shell = await manager.plan('dsh', 'shell');
  assert.equal((await manager.apply(shell)).ok, true);
  state.userPath = path.join(home, 'DSH 目录');
  put(path.join(state.userPath, 'dsh.exe'));
  const cli = await manager.plan('dsh', 'cli');
  assert.equal(cli.kind, 'path');
  assert.equal((await manager.apply(cli)).ok, true);
  assert.deepEqual(env.Path.split(path.delimiter).slice(0, 2), [path.dirname(ps), state.userPath]);
  assert.ok(calls.filter(({ exe }) => exe === ps).every(({ args }) => args.includes('-NoProfile') && args.includes('-NonInteractive')));
  let reads = 0;
  const runSync = (file, args) => {
    assert.equal(file, ps);
    assert.ok(args.at(-1).includes('GetEnvironmentVariable'));
    reads++;
    return state.userPath;
  };
  const fresh = { ...original };
  const reopened = tools({ env: fresh, runSync });
  reopened.restore();
  reopened.restore();
  assert.equal(reads, 1);
  assert.equal(fresh.Path, env.Path);
  state.userPath = '';
  const stale = { ...original };
  tools({ env: stale, runSync }).restore();
  assert.ok(!stale.Path.includes(fresh.Path.split(path.delimiter)[1]));
});

test('忽略损坏、越界和未经确认的修复记录，不检查项目目录', async (t) => {
  const { dataRoot, env, tools, calls, home } = fixture(t);
  const project = path.join(home, 'project');
  put(path.join(project, 'opencode.exe'));
  put(path.join(project, 'node_modules', '.bin', 'dsh.cmd'));
  env.Path = [env.Path, path.join(project, 'node_modules', '.bin'), '.', '..', 'relative'].join(path.delimiter);
  const before = env.Path;
  put(path.join(dataRoot, 'repair', 'opencode.json'), JSON.stringify({ dir: project, binary: 'opencode.exe' }));
  put(path.join(dataRoot, 'repair', 'dsh.json'), JSON.stringify({ installation: '../../project', binary: 'dsh.cmd' }));
  put(path.join(dataRoot, 'repair', 'shell.json'), '{');
  const manager = tools();
  manager.restore();
  assert.equal(env.Path, before);
  for (const [engine, id] of [['opencode', 'cli'], ['dsh', 'cli'], ['arbitrary', 'cli'], ['dsh', '../bad']]) {
    assert.equal((await manager.plan(engine, id)).kind, 'guide');
  }
  assert.equal(calls.length, 0);
  assert.equal((await tools({ platform: 'linux' }).plan('opencode', 'cli')).kind, 'guide');
});

test('npm 缺失或 Node 不兼容时仅给出指引，按 Harness 官方 engines 判定', async (t) => {
  const { tools, state, runtime, calls } = fixture(t);
  const manager = tools();
  assert.match((await manager.plan('dsh', 'cli')).detail, /npm/);
  runtime();
  for (const node of ['v22.22.0', 'v24.22.2', 'v25.3.0', 'v26.13.0', 'v27.0.0-pre.1']) {
    state.node = node;
    const plan = await manager.plan('dsh', 'cli');
    assert.equal(plan.kind, 'guide', node);
    assert.match(plan.detail, /24\.22\.3/);
  }
  for (const node of ['v24.22.3', 'v24.23.0', 'v26.13.1', 'v27.0.0']) {
    state.node = node;
    assert.equal((await manager.plan('dsh', 'cli')).kind, 'install', node);
  }
  assert.equal((await tools({ arch: 'ia32' }).plan('opencode', 'cli')).kind, 'guide');
  assert.equal(calls.filter(({ args }) => args.includes('install')).length, 0);
});

test('安装只在确认后调用固定 npm，两个引擎独立持久化且仅暴露自己的入口', async (t) => {
  const { env, dataRoot, calls, tools, runtime, npm, nodePath, state } = fixture(t);
  const original = env.Path;
  const manager = tools();
  runtime();
  state.install = (folder) => {
    const cli = path.join(folder, 'node_modules', '@opencode');
    put(path.join(cli, 'cli', 'package.json'), '{}');
    put(path.join(cli, 'cli-windows-x64', 'bin', 'opencode.exe'), 'native');
  };
  const first = await manager.plan('opencode', 'cli');
  assert.equal(first.kind, 'install');
  assert.match(first.detail, /@opencode\/cli@2\.5\.1/);
  assert.match(first.detail, /首次下载可能需要数分钟/);
  assert.equal((await manager.apply(first)).ok, true);
  state.install = (folder) => put(path.join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  const second = await manager.plan('dsh', 'cli');
  assert.equal(second.kind, 'install');
  assert.match(second.detail, /@deepseek-ai\/dsh@0\.3\.0-rc\.2/);
  assert.equal((await manager.apply(second)).ok, true);
  const installs = calls.filter(({ args }) => args.includes('install'));
  assert.deepEqual(installs.map(({ args }) => args.at(-1)), ['@opencode/cli@2.5.1', '@deepseek-ai/dsh@0.3.0-rc.2']);
  for (const { exe, args, options } of installs) {
    assert.equal(exe, nodePath);
    assert.equal(args[0], npm);
    assert.equal(args[args.indexOf('--prefix') + 1], options.cwd);
    assert.equal(path.dirname(options.cwd), path.join(dataRoot, 'repair'));
    assert.ok(args.includes('--global=false') && args.includes('--ignore-scripts') && args.includes('--no-bin-links'));
    assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
    assert.equal(options.timeout, 8 * 60_000);
    assert.ok(!options.shell);
  }
  const [oc, dsh, old] = env.Path.split(path.delimiter);
  assert.deepEqual(fs.readdirSync(oc), ['opencode.exe']);
  assert.deepEqual(fs.readdirSync(dsh), ['dsh.cmd']);
  assert.ok(fs.readFileSync(path.join(dsh, 'dsh.cmd'), 'utf8').includes(nodePath));
  assert.equal(old, original);
  const fresh = { ...env, Path: original };
  tools({ env: fresh }).restore();
  assert.equal(fresh.Path, env.Path);
});

test('失败时不泄露原始输出，清理未完成的私有安装并保留旧副本和设置', async (t) => {
  const { dataRoot, state, tools, env, runtime } = fixture(t);
  runtime();
  const manager = tools();
  const before = env.Path;
  const old = put(path.join(before, 'dsh.cmd'), 'previous');
  state.broken.push(old);
  const settings = put(path.join(dataRoot, 'harness.json'), 'configuration');
  const record = put(path.join(dataRoot, 'repair', 'dsh.json'), 'previous record');
  for (const [code, reason] of [['ENOTFOUND', /网络/], ['EACCES', /权限/], ['ENOSPC', /空间/], ['ETIMEDOUT', /超时/], ['other', /未完成/]]) {
    state.install = () => { throw Object.assign(new Error('private-user-data'), { code, stderr: 'private-stderr' }); };
    const plan = await manager.plan('dsh', 'cli');
    const result = await manager.apply(plan);
    assert.equal(result.ok, false);
    assert.match(result.message, reason);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.deepEqual(fs.readdirSync(path.dirname(record)), ['dsh.json']);
    assert.equal(fs.readFileSync(record, 'utf8'), 'previous record');
    assert.equal(fs.readFileSync(old, 'utf8'), 'previous');
    assert.equal(fs.readFileSync(settings, 'utf8'), 'configuration');
    assert.equal(env.Path, before);
  }
  state.install = () => {};
  assert.equal((await manager.apply(await manager.plan('dsh', 'cli'))).ok, false);
  assert.equal(env.Path, before);
});

test('同一数据目录的多个服务在安装期间互斥', async (t) => {
  const { tools, state, runtime, calls } = fixture(t);
  runtime();
  const first = tools();
  const second = tools();
  const stale = await second.plan('dsh', 'cli');
  const entered = Promise.withResolvers();
  const leave = Promise.withResolvers();
  state.install = async (folder) => {
    entered.resolve();
    await leave.promise;
    put(path.join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  };
  const stages = [];
  const pending = first.apply(await first.plan('dsh', 'cli'), stage => stages.push(stage));
  await entered.promise;
  try {
    assert.deepEqual(stages, ['installing']);
    const duplicate = await second.apply(await second.plan('dsh', 'cli'));
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.message, /另一个窗口/);
  } finally { leave.resolve(); }
  assert.equal((await pending).ok, true);
  assert.deepEqual(stages, ['installing', 'verifying']);
  const changed = await second.apply(stale);
  assert.equal(changed.ok, false);
  assert.match(changed.message, /另一个窗口已更新/);
  assert.equal(calls.filter(({ args }) => args.includes('install')).length, 1);
});

test('恢复全局 npm 里的一个引擎时，不让同目录损坏的命令抢在另一个私有安装前面', async (t) => {
  const { env, tools, runtime, state } = fixture(t);
  runtime();
  const manager = tools();
  const npm = path.join(env.APPDATA, 'npm');
  put(path.join(npm, 'opencode.cmd'));
  state.broken.push(put(path.join(npm, 'dsh.cmd')));
  state.install = (folder) => put(path.join(folder, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  assert.equal((await manager.apply(await manager.plan('dsh', 'cli'))).ok, true);
  assert.equal((await manager.apply(await manager.plan('opencode', 'cli'))).ok, true);
  const [first, second] = env.Path.split(path.delimiter);
  assert.equal(second, npm);
  assert.deepEqual(fs.readdirSync(first), ['dsh.cmd']);
});

test('安装超时后不遍历指向外部目录的链接，也不移除被替换的目录', async (t) => {
  const { home, tools, state, runtime } = fixture(t);
  runtime();
  const manager = tools();
  const original = put(path.join(home, 'original', 'keep.txt'), 'untouched');
  let pending;
  let simulated = false;
  state.install = (folder) => {
    pending = folder;
    const target = path.join(folder, 'external');
    try { fs.symlinkSync(path.dirname(original), target, 'junction'); }
    catch (error) {
      if (error.code !== 'EPERM') throw error;
      // Some Windows test sandboxes do not allow creating real junctions.
      simulated = true;
      fs.mkdirSync(target);
      const isLink = fs.Dirent.prototype.isSymbolicLink;
      t.mock.method(fs.Dirent.prototype, 'isSymbolicLink', function () {
        return this.name === 'external' || isLink.call(this);
      });
    }
    throw Object.assign(new Error(), { killed: true });
  };
  const result = await manager.apply(await manager.plan('dsh', 'cli'));
  assert.equal(result.ok, false);
  assert.match(result.message, /超时/);
  assert.equal(fs.readFileSync(original, 'utf8'), 'untouched');
  const link = fs.lstatSync(path.join(pending, 'external'));
  assert.ok(simulated ? link.isDirectory() : link.isSymbolicLink());
  state.install = (folder) => {
    pending = folder;
    fs.renameSync(folder, folder + '.moved');
    put(path.join(folder, 'keep.txt'), 'replacement');
    throw Object.assign(new Error(), { killed: true });
  };
  assert.equal((await manager.apply(await manager.plan('dsh', 'cli'))).ok, false);
  assert.equal(fs.readFileSync(path.join(pending, 'keep.txt'), 'utf8'), 'replacement');
});
