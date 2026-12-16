import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { dshStream, findDsh, listDshModels, probeDsh, probeDshCredential, startDsh } from '../src/dsh.mjs';
import { activityTracker, toolExitCode, toolFailed } from '../src/progress.mjs';
import { readyFile } from '../skills/opencode-execute/guard/test-writes.mjs';
import { plugin } from './helpers.mjs';

const session = { type: 'session', sessionId: 'task-1' };
const final = { type: 'final', sessionId: session.sessionId, reason: { kind: 'completed' }, text: '[SUCCESS] 完成' };

test('Harness 只采用最终答复，确认会话、结束原因和进程状态', () => {
  const events = dshStream();
  assert.equal(events.observe(session).sessionId, session.sessionId);
  assert.deepEqual(events.observe({ type: 'thinking', text: 'secret' }), { type: 'reasoning' });
  assert.equal(events.observe({ type: 'text', text: '[SUCCESS] interim' }), null);
  assert.equal(events.observe(final).text, final.text);
  assert.equal(events.failure(0), '');
  assert.match(events.failure(2), /2/);
  assert.match(events.failure(null, 'SIGTERM'), /SIGTERM/);
  for (const stream of [
    [session], [final], [session, session, final], [session, final, final],
    [session, { ...final, reason: null }], [session, { ...final, reason: { kind: 'interrupted' } }],
    [session, { ...final, sessionId: 'other' }], [session, { ...final, truncated: true }],
    [session, { type: 'error', message: 'provider failed' }, final],
  ]) {
    const candidate = dshStream();
    for (const event of stream) candidate.observe(event);
    assert.match(candidate.failure(0), /DeepSeek Harness/);
  }
});

test('Harness 活动按 callId 关联，不把工具返回或文本声称当成命令成功', () => {
  const events = dshStream();
  const activity = activityTracker();
  function observe(event) {
    const translated = events.observe(event);
    if (translated) activity.observe(translated);
    return translated?.part;
  }
  observe(session);
  observe({ type: 'status', phase: 'step_start' });
  const input = { command: 'npm test', workdir: 'app' };
  observe({ type: 'tool_call', callId: 'a', tool: 'pwsh', input });
  observe({ type: 'tool_call', callId: 'b', tool: 'bash', input: { command: 'npm run build' } });
  const result = { type: 'tool_result', status: 'completed' };
  const built = observe({ ...result, callId: 'b', result: 'successfully built' });
  assert.equal(toolExitCode(built), undefined);
  const failed = observe({ ...result, callId: 'a', result: 'error\r\n[exit code: 7]\r\n' });
  assert.equal(failed.tool, 'powershell');
  assert.deepEqual(failed.state.input, input);
  assert.equal(toolExitCode(failed), 7);
  assert.ok(toolFailed(failed));
  observe({ type: 'status', phase: 'step_end' });
  assert.equal(activity.state.steps, 1);
  assert.equal(activity.state.tools, 2);
  assert.ok(activity.state.events.some(({ label }) => label === '运行命令失败'));
  assert.doesNotMatch(JSON.stringify(activity.state), /npm/);
  assert.equal(events.observe({ ...result, callId: 'unknown', result: '[SUCCESS]' }), null);
  observe({ type: 'tool_call', callId: 'c', tool: 'pwsh', input, truncated: true });
  const incomplete = observe({ ...result, callId: 'c', result: '[exit code: 0]', truncated: true });
  assert.equal(incomplete.state.input, undefined);
  assert.equal(toolExitCode(incomplete), undefined);
});

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-dsh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const work = path.join(root, '项目 & files');
  const scratch = path.join(root, '临时 & 目录');
  const bin = path.join(root, '中文 & cli (%TEMP%)!');
  for (const folder of [bin, work, scratch]) fs.mkdirSync(folder);
  const command = path.join(bin, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  const script = fs.readFileSync(new URL('./fixtures/dsh-adapter.mjs', import.meta.url), 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'cli.mjs'), script);
    fs.writeFileSync(command, '@echo off\r\n"' + process.execPath + '" "%~dp0cli.mjs" %*\r\nexit /b %errorlevel%\r\n');
  } else {
    fs.writeFileSync(command, '#!' + process.execPath + '\n' + script, { mode: 0o700 });
    fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
  }
  const env = { PATH: bin, SystemRoot: process.env.SystemRoot, OPENCODE_TASK_TEMP: scratch };
  return { command, workspace: work, env, prompt: '交付 中文\n" & echo fail > unexpected.txt & %TEMP% ! | (x)\n' };
}

async function capture(options) {
  const child = await startDsh(options);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let problem;
    child.on('error', (error) => { problem = error.message; });
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
    child.once('close', (exitCode) => resolve({ exitCode, stdout, stderr, problem }));
  });
}

test('Harness 探测只读版本，交接使用工作区权限和标准输入，兼容路径包含空格和特殊字符', async (t) => {
  const opts = workspace(t);
  assert.equal(findDsh(opts.env), opts.command);
  assert.equal(findDsh({ PATH: '.' }), '');
  await assert.rejects(startDsh({ ...opts, env: { PATH: '' } }), /未找到/);
  assert.equal(await probeDsh(opts), '1.2.3-rc.2');
  for (const noTestCode of [false, true]) {
    const result = await capture({ ...opts, noTestCode });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.problem, undefined);
    const patch = path.join(opts.env.OPENCODE_TASK_TEMP, noTestCode ? 'guard.patch.yml' : 'task.patch.yml');
    assert.match(fs.readFileSync(patch, 'utf8'), /session-title-llm\n  disabled: true/);
    const { cwd, ...request } = JSON.parse(result.stdout);
    assert.equal(fs.realpathSync.native(cwd), fs.realpathSync.native(opts.workspace));
    assert.deepEqual(request, { prompt: opts.prompt, mode: 'workspace-write',
      args: ['--profile', 'headless', '--patch', patch,
        '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--json', '-'] });
    assert.deepEqual(fs.readdirSync(opts.workspace), []);
  }
});

const profile = [
  '# == profile',
  '- id: agent-default-model',
  '  name: model-plugin',
  '  config:',
  '    provider: my-provider',
  '    model: "test: 快速 #4"',
  '    reasoningEffort: low',
  '- id: agent-team',
  '  config: { maxTasks: 13, defaultEnabled: true }',
  '- id: extension',
  '  config: { unrelated: PRIVATE, expression: !!js ctx.placeholder }',
].join('\n');

function withModels(t) {
  const opts = workspace(t);
  const env = opts.env;
  env.DSH_HOME = env.OPENCODE_TASK_TEMP;
  env.DSH_FIXTURE_COUNT = path.join(env.DSH_HOME, 'calls');
  env.DSH_FIXTURE_PROFILE = JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'default', reasoningEffort: 'low' } },
    { id: 'agent-team', config: { maxTasks: 8, defaultEnabled: false } },
    { id: 'credentials', disabled: true },
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { models: [{ id: 'default' }] } },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { magpie: {
      apiKeyEnv: 'PRIVATE_ROUTE_KEY', baseURL: 'https://PRIVATE.invalid',
      models: [{ id: 'auto/group/flash', name: 'Flash' }, { id: 'auto/pro', name: 'Pro' }],
    } } } },
  ]);
  return { ...opts, dshModel: 'magpie/auto/group/flash' };
}

test('Harness 模型列表仅读取本地配置，按选定路由检查凭据，未指定时跟随默认值', async (t) => {
  const opts = withModels(t);
  const { env } = opts;
  env.DEEPSEEK_API_KEY = 'PRIVATE_default';
  const catalog = await listDshModels(opts);
  assert.deepEqual(catalog, {
    models: [opts.dshModel, 'magpie/auto/pro', 'deepseek-official/default'],
    names: { [opts.dshModel]: 'Flash', 'magpie/auto/pro': 'Pro' },
    defaultModel: 'deepseek-official/default',
  });
  const missing = await probeDshCredential(opts);
  assert.equal(missing.status, 'error');
  assert.match(missing.message, /magpie\/auto\/group\/flash.*MISSING_CREDENTIAL/);
  assert.doesNotMatch(missing.message, /DEEPSEEK_API_KEY|PRIVATE/);
  await assert.rejects(startDsh(opts), /MISSING_CREDENTIAL/);
  for (const dshModel of ['', undefined]) {
    const result = await probeDshCredential({ ...opts, dshModel });
    assert.equal(result.status, 'ok');
    assert.match(result.message, /deepseek-official\/default/);
  }
  assert.equal(fs.readFileSync(env.DSH_FIXTURE_COUNT, 'utf8'), 'inspect\n'.repeat(5));
  assert.deepEqual(fs.readdirSync(env.DSH_HOME), ['calls']);
  assert.deepEqual(fs.readdirSync(opts.workspace), []);
});

test('显式 Harness 模型仅写入任务 patch，保留多段模型 ID、推理等级和团队选项，预检共用一次读取', async (t) => {
  for (const dshEffort of [undefined, 'max']) {
    const opts = withModels(t);
    const { env } = opts;
    env.PRIVATE_ROUTE_KEY = 'PRIVATE_present';
    const initial = env.DSH_FIXTURE_PROFILE;
    const result = await capture({ ...opts, dshEffort, dshTeam: true });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(env.DSH_FIXTURE_PROFILE, initial);
    assert.equal(fs.readFileSync(env.DSH_FIXTURE_COUNT, 'utf8'), 'inspect\nrun\n');
    const patch = fs.readFileSync(path.join(env.DSH_HOME, 'task.patch.yml'), 'utf8');
    assert.deepEqual(parse(patch), [
      { id: 'session-title-llm', disabled: true },
      { id: 'agent-default-model', config: { provider: 'magpie', model: 'auto/group/flash', reasoningEffort: dshEffort ?? 'low' } },
      { id: 'agent-team', config: { maxTasks: 8, defaultEnabled: true } },
    ]);
    assert.doesNotMatch(result.stdout + result.stderr + patch, /PRIVATE|apiKeyEnv|baseURL/);
    assert.deepEqual(fs.readdirSync(opts.workspace), []);
  }
});

test('选择后模型消失、动态替换或读取失败时禁止静默回退，不发送任务或写入 patch', async (t) => {
  const opts = withModels(t);
  const { env } = opts;
  env.DEEPSEEK_API_KEY = 'PRIVATE_default';
  env.PRIVATE_ROUTE_KEY = 'PRIVATE_present';
  await assert.rejects(startDsh({ ...opts, dshModel: 'bad\ninput' }), /选项无效/);
  assert.deepEqual(fs.readdirSync(env.DSH_HOME), []);
  const initial = env.DSH_FIXTURE_PROFILE;
  assert.ok((await listDshModels(opts)).models.includes(opts.dshModel));
  for (const source of [initial.replace('auto/group/flash', 'removed'), '[PRIVATE', '[]']) {
    env.DSH_FIXTURE_PROFILE = source;
    const issue = await probeDshCredential(opts);
    assert.equal(issue.status, 'error');
    assert.equal(issue.invalidModel, true);
    assert.doesNotMatch(issue.message, /PRIVATE|MISSING_CREDENTIAL/);
    await assert.rejects(startDsh(opts), (error) => error.message === issue.message);
  }
  env.DSH_FIXTURE_DUMP_CODE = '1';
  await assert.rejects(listDshModels(opts), /headless/);
  assert.doesNotMatch(fs.readFileSync(env.DSH_FIXTURE_COUNT, 'utf8'), /run/);
  assert.deepEqual(fs.readdirSync(env.DSH_HOME), ['calls']);
});

test('Harness 凭据预检和选项共用一次配置读取，保留模型与任务数，合并禁测钩子，始终只执行一次', async (t) => {
  for (const [dshEffort, dshTeam, noTestCode] of [
    [null, null, false], ['max', true, true], ['high', false, false], ['low', null, false],
    ['off', undefined, false], [null, false, false], [undefined, true, false],
  ]) {
    const opts = workspace(t);
    const env = opts.env;
    env.DSH_FIXTURE_COUNT = path.join(env.OPENCODE_TASK_TEMP, 'calls');
    env.DSH_FIXTURE_PROFILE = profile;
    const result = await capture({ ...opts, dshEffort, dshTeam, noTestCode });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.problem, undefined);
    const calls = fs.readFileSync(env.DSH_FIXTURE_COUNT, 'utf8');
    assert.equal(calls, 'inspect\nrun\n');
    const patch = path.join(env.OPENCODE_TASK_TEMP, noTestCode ? 'guard.patch.yml' : 'task.patch.yml');
    const content = fs.readFileSync(patch, 'utf8');
    assert.doesNotMatch(content + result.stderr + result.stdout, /PRIVATE|model-plugin|placeholder/);
    const expected = [{ id: 'session-title-llm', disabled: true }];
    if (dshEffort != null) expected.push({ id: 'agent-default-model', config: {
      provider: 'my-provider', model: 'test: 快速 #4', reasoningEffort: dshEffort,
    } });
    if (dshTeam != null) expected.push({ id: 'agent-team', config: { maxTasks: 13, defaultEnabled: dshTeam } });
    if (noTestCode) expected.push({ insert: [{ id: 'executor-no-test-code', name: './dsh.mjs' }] });
    assert.deepEqual(parse(content), expected);
  }
});

test('Harness 非法选项不写入也不启动，配置缺失、异常或无法保留时不发送任务或泄露原文', async (t) => {
  const opts = workspace(t);
  const scratch = opts.env.OPENCODE_TASK_TEMP;
  opts.env.DSH_FIXTURE_COUNT = path.join(scratch, 'calls');
  for (const options of [{ dshEffort: 'max\n- insert: []' }, { dshEffort: 1 }, { dshTeam: 'false' }, { dshTeam: 1 }]) {
    await assert.rejects(startDsh({ ...opts, ...options }), /选项无效|等级无效/);
    assert.deepEqual(fs.readdirSync(scratch), []);
  }
  for (const [data, exit] of [
    [profile, 2], ['[PRIVATE', 0], ['[]', 0],
    [profile.replace('my-provider', '!!js ctx.PRIVATE'), 0],
    [profile.replace('maxTasks: 13', 'maxTasks: PRIVATE'), 0],
  ]) {
    opts.env.DSH_FIXTURE_PROFILE = data;
    opts.env.DSH_FIXTURE_DUMP_CODE = String(exit);
    await assert.rejects(startDsh({ ...opts, dshEffort: 'max', dshTeam: true }),
      (error) => /配置/.test(error.message) && !/PRIVATE/.test(error.message));
    assert.deepEqual(fs.readdirSync(scratch), ['calls']);
  }
  assert.doesNotMatch(fs.readFileSync(opts.env.DSH_FIXTURE_COUNT, 'utf8'), /run/);
});

test('Harness 配置读取中可停止，不会继续交接', { timeout: 10_000 }, async (t) => {
  const opts = workspace(t);
  const counter = path.join(opts.env.OPENCODE_TASK_TEMP, 'calls');
  opts.env.DSH_FIXTURE_COUNT = counter;
  opts.env.DSH_FIXTURE_WAIT = '1';
  await assert.rejects(startDsh({ ...opts, dshTeam: true, stopRequested: () => fs.existsSync(counter) }), /已取消/);
  assert.equal(fs.readFileSync(counter, 'utf8'), 'inspect\n');
});

test('Harness 未加载禁测钩子时不写入真实任务', async (t) => {
  const opts = workspace(t);
  opts.env.DSH_FIXTURE_SKIP_GUARD = '1';
  const result = await capture({ ...opts, noTestCode: true });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.problem, /未发送任务/);
});

test('Harness 限制单次请求并保留 Max 和更低的模型或工具上限', async () => {
  const { apply } = await import(pathToFileURL(path.join(plugin, 'skills/opencode-execute/guard/dsh.mjs')));
  let handle;
  apply({
    on(name, fn) { assert.equal(name, 'agent/request'); handle = fn; },
    llm: { resolveModelInfo: async (_, model) => model === 'small' ? { defaultMaxTokens: 32000 } : {} },
  }, { maxOutputTokens: 128000, noTestCode: false });
  const call = { provider: 'demo', model: 'main', reasoningEffort: 'max' };
  assert.deepEqual(await handle({}, () => call), { ...call, maxTokens: 128000 });
  assert.equal((await handle({}, () => ({ ...call, model: 'small' }))).maxTokens, 32000);
  assert.equal((await handle({}, () => ({ ...call, maxTokens: 1200 }))).maxTokens, 1200);
});

test('Harness 团队事件仅记录分工，关闭时拒绝委派，成功的语法检查仅在文件未变时复用', async t => {
  const dir = workspace(t).env.OPENCODE_TASK_TEMP;
  for (const name of ['test-writes.mjs', 'dsh.mjs']) {
    fs.copyFileSync(path.join(plugin, 'skills/opencode-execute/guard', name), path.join(dir, name));
  }
  const guard = await import(pathToFileURL(path.join(dir, 'dsh.mjs')));
  const listeners = {};
  let check;
  guard.apply({ on(name, fn) { listeners[name] = fn; }, tools: { guard(fn) { check = fn; } } },
    { observeTeam: true, disableTeam: true, noTestCode: true });
  for (const name of ['subagent', 'subagent_fork']) assert.match(check({ name }), /disabled/);
  assert.match(check({ name: 'pwsh', arguments: { command: 'node -e "console.assert(false)"' } }), /prohibits/);
  listeners['subagent/start']({ id: 'agent', runId: '1' });
  const observe = (type, data) => listeners['session/event']({ id: 'session' }, { type, data });
  observe('subagent/catalog', { childId: 'agent', name: 'waves', label: '制作海浪', prompt: 'PRIVATE' });
  listeners['subagent/end']({ id: 'agent', runId: '1', stopReason: 'completed', lastAssistantMessage: 'PRIVATE' });
  const file = path.join(dir, 'example.js');
  fs.writeFileSync(file, 'const x = 1;');
  const call = { name: 'pwsh', arguments: { command: 'node --check "' + file + '"' } };
  const finish = isError => {
    observe('tool/call', { ...call, callId: 'a' });
    observe('tool/result', { meta: { cwd: process.cwd() }, message: { toolCallId: 'a', isError,
      content: [{ type: 'text', text: '(no output)' }] } });
  };
  finish(true);
  assert.equal(check(call), undefined);
  finish(false);
  assert.match(check(call), /already checked/);
  fs.writeFileSync(file, 'const x = 2;');
  assert.equal(check(call), undefined);
  const events = fs.readFileSync(path.join(dir, '.agent-bridge-activity.jsonl'), 'utf8');
  assert.match(events, /制作海浪/);
  assert.doesNotMatch(events, /PRIVATE|console\.assert|example\.js/);
});

test('Harness 工具钩子识别原生文件编辑、补丁、终端命令与临时测试页', async (t) => {
  const dir = workspace(t).env.OPENCODE_TASK_TEMP;
  for (const name of ['test-writes.mjs', 'dsh.mjs']) {
    fs.copyFileSync(path.join(plugin, 'skills/opencode-execute/guard', name), path.join(dir, name));
  }
  const guard = await import(pathToFileURL(path.join(dir, 'dsh.mjs')));
  let check;
  guard.apply({ tools: { guard(fn) { check = fn; } } });
  assert.ok(fs.existsSync(path.join(dir, readyFile)));
  for (const [name, args] of [
    ['write', { file_path: path.join(dir, 'probe.html'), content: '...' }],
    ['edit', { file_path: 'code.py', new_string: 'import pytest' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Add File: app.test.ts\n+abc\n*** End Patch' }],
    ['str_replace_editor', { command: 'insert', path: 'tests/unit.py', new_str: 'pass' }],
    ['pwsh', { command: 'Set-Content .\\probe.js "hello"' }],
    ['bash', { command: 'echo "test" > tests/run.sh' }],
  ]) assert.match(check({ name, arguments: args }), /prohibits writing test code/, name);
  for (const [name, args] of [
    ['read', { file_path: 'tests/a.ts' }], ['write', { file_path: 'index.html', content: '<canvas>' }],
    ['pwsh', { command: 'npm test' }], ['str_replace_editor', { command: 'view', path: 'tests/unit.py' }],
  ]) assert.equal(check({ name, arguments: args }), undefined);
});
