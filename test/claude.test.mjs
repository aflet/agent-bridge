import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { read, scenario, ticket } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
function setup(t) {
  const s = scenario(t);
  const cli = path.join(s.env.PATH.split(path.delimiter)[0], 'claude.cmd');
  const script = fileURLToPath(new URL('./fixtures/claude.cjs', import.meta.url));
  fs.writeFileSync(cli, '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  fs.copyFileSync(cli, path.join(path.dirname(cli), 'claude-agent-acp.cmd'));
  const calls = path.join(s.workspace, 'claude.jsonl');
  return { ...s, cli, calls };
}

test('Claude 交付文件后附加无错误行时，原始日志保留，任务、历史和交付回执均正常', windows, async t => {
  const s = setup(t);
  s.env.FAKE_CLAUDE_EMPTY_ERROR = '1';
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'claude' });
  const receipt = await a.call('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
    plan: { goal: '生成产物.txt', steps: ['写入文件'] } });
  const id = ticket(receipt);
  const done = (await a.call('await_result', { ticket: id })).structuredContent;
  assert.equal(done.exitCode, 0);
  assert.equal(done.status, 'done', done.problem);
  assert.deepEqual(done.artifacts, [path.join(s.workspace, '产物.txt')]);
  assert.match(done.report, /未在浏览器中打开/);
  assert.doesNotMatch(done.report, /\[ERROR\]/);
  const status = await a.status(id);
  const history = (await a.call('history', { panel: a.panel })).structuredContent.items[0];
  assert.equal(status.status, 'done');
  assert.equal(history.status, 'done');
  assert.deepEqual(Object.keys(status.activity.startup.durations), ['prepare', 'initialize', 'session', 'configure']);
  assert.deepEqual(history.activity.startup, status.activity.startup);
  assert.equal(status.activity.startup.stage, undefined);
  assert.match(fs.readFileSync(s.file(id, 'opencode.log'), 'utf8'), /\[ERROR\] 无/);
  assert.match(read(s.calls).prompt, /没有错误时.*省略.*\[ERROR\]/);
});

test('Claude Code 项目覆盖、ACP 传输、工具钩子、授权检查、历史和重放共用原任务流程', windows, async t => {
  const s = setup(t);
  const a = await s.start();
  const initial = await a.settings({ enabled: true, model: 'fake/open', dshTeam: true, claudeModel: 'opus' });
  assert.equal(initial.structuredContent.claudeMaxOutputTokens, 128000);
  for (const value of ['--help', 'a & echo bad', '%PATH%', 'bad\ninput']) {
    assert.ok((await a.settings({ claudeModel: value })).isError);
  }
  const project = { workspace: s.workspace, panel: a.panel };
  const saved = await a.call('project', { ...project, action: 'save', overrides: {
    engine: 'claude', paused: false, model: null, outputDirectory: null, claudeModel: 'sonnet[1m]', claudeEffort: 'max', claudeMaxOutputTokens: 8192,
  } });
  assert.equal(saved.structuredContent.effective.claudeModel, 'sonnet[1m]');
  const check = (await a.call('self_check', project)).structuredContent;
  assert.equal(check.engine, 'claude');
  assert.equal(check.checks.find(item => item.id === 'cli').status, 'ok');
  assert.deepEqual(fs.readdirSync(s.workspace), []);
  const request = { workspace: s.workspace, requestId: randomUUID(), plan: {
    goal: '生成产物.txt & %PATH% | 中文', steps: ['执行'], constraints: ['不要写测试代码'],
    managedChecks: [{ name: '检查', command: 'Add-Content -Path ./verified.txt -Value once' }],
  } };
  const handoff = await a.call('execute_plan', request);
  assert.equal(handoff.structuredContent.engine, 'claude');
  const id = ticket(handoff);
  const done = (await a.call('await_result', { ticket: id })).structuredContent;
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.engine, 'claude');
  assert.deepEqual(done.artifacts, [path.join(s.workspace, '产物.txt')]);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'verified.txt'), 'utf8').trim(), 'once');
  const call = read(s.calls);
  assert.match(call.prompt, /产物\.txt & %PATH% \| 中文/);
  assert.deepEqual(call.attachments, []);
  assert.equal(call.blocked, 'deny');
  assert.equal(call.tokens, '8192');
  assert.deepEqual(call.args, []);
  assert.equal(call.options.model, 'sonnet[1m]');
  assert.equal(call.controls.mode, 'acceptEdits');
  assert.equal(call.controls.model, 'sonnet[1m]');
  assert.equal(call.controls.effort, 'max');
  assert.equal((await a.status(id)).claudeEffort, 'max');
  assert.equal(call.options.allowDangerouslySkipPermissions, false);
  assert.equal(call.options.persistSession, false);
  assert.equal(call.options.strictMcpConfig, true);
  assert.doesNotMatch(fs.readFileSync(s.file(id, 'opencode.log'), 'utf8'), /PRIVATE|SECRET/);
  const state = await a.status(id);
  assert.equal(state.activity.testBlocked, 1);
  assert.equal(state.activity.tools, 1);
  assert.equal(state.activity.steps, 1);
  assert.equal(state.dshTeam, undefined);
  assert.equal(state.claudeModel, 'sonnet[1m]');
  assert.equal((await a.call('history', { panel: a.panel })).structuredContent.items[0].claudeModel, 'sonnet[1m]');
  assert.ok(!fs.existsSync(s.file(id, 'temp')));
  await a.call('project', { ...project, action: 'reset' });
  assert.equal(ticket(await a.call('execute_plan', request)), id);
  assert.equal((await a.settings()).structuredContent.claudeModel, 'opus');
});

test('Claude CLI 缺失、认证失败、缺少结果均不误报，不回退，重试保留快照或只切换一次', windows, async t => {
  const s = setup(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'claude', claudeModel: 'sonnet', claudeEffort: 'high', claudeMaxOutputTokens: 6789 });
  const id = ticket(await a.delegate('认证错误'));
  const state = await a.until(id, 'failed');
  assert.deepEqual(state.retryEngines, ['opencode', 'dsh']);
  assert.match(state.problem, /认证/);
  assert.doesNotMatch(JSON.stringify(state) + fs.readFileSync(s.file(id, 'opencode.log'), 'utf8'), /SECRET|PRIVATE/);
  await a.settings({ claudeModel: 'opus', claudeEffort: 'low', claudeMaxOutputTokens: 4096 });
  const next = (await a.call('job_retry', { ticket: id })).structuredContent.ticket;
  const retry = await a.until(next, 'failed');
  assert.equal(retry.claudeModel, 'sonnet');
  assert.equal(retry.claudeEffort, 'high');
  assert.equal(retry.maxOutputTokens, 6789);
  await a.until(ticket(await a.delegate('没有结果')), 'failed');
  assert.equal(fs.existsSync(path.join(s.workspace, 'calls.jsonl')), false);
  await a.settings({ engine: 'opencode' });
  const other = ticket(await a.delegate('fail-once'));
  assert.deepEqual((await a.until(other, 'failed')).retryEngines, ['dsh', 'claude']);
  const switched = (await a.call('job_retry', { ticket: other, engine: 'claude' })).structuredContent.ticket;
  assert.equal((await a.until(switched, 'done')).claudeModel, 'opus');
  assert.equal((await a.status(switched)).claudeEffort, 'low');
  assert.equal((await a.settings()).structuredContent.engine, 'opencode');
  fs.unlinkSync(s.cli);
  await a.settings({ engine: 'claude' });
  assert.match((await a.until(ticket(await a.delegate('缺少CLI')), 'startup_failed')).problem, /未找到 Claude Code/);
});

test('Claude Code 禁测钩子未加载时不交接，版本自检拒绝过旧 CLI', windows, async t => {
  const s = setup(t);
  s.env.FAKE_CLAUDE_VERSION = '2.1.258';
  s.env.FAKE_NO_GUARD = '1';
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'claude' });
  const checks = (await a.call('self_check', { panel: a.panel })).structuredContent.checks;
  assert.match(checks.find(item => item.id === 'cli').message, /升级/);
  const state = await a.until(ticket(await a.delegate('禁止写测试代码')), 'startup_failed');
  assert.match(state.problem, /未发送任务/);
  assert.ok(!fs.existsSync(s.calls));
});

test('Claude ACP 适配器缺失时显示安装方法，绝不直连 Claude 或切换引擎', windows, async t => {
  const s = setup(t);
  fs.unlinkSync(path.join(path.dirname(s.cli), 'claude-agent-acp.cmd'));
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'claude' });
  const checks = (await a.call('self_check', { panel: a.panel })).structuredContent.checks;
  const cli = checks.find(item => item.id === 'cli');
  assert.equal(cli.status, 'error');
  assert.match(cli.guide, /@agentclientprotocol\/claude-agent-acp/);
  const state = await a.until(ticket(await a.delegate('测试')), 'startup_failed');
  assert.match(state.problem, /claude-agent-acp/);
  assert.ok(!fs.existsSync(s.calls));
  assert.ok(!fs.existsSync(path.join(s.workspace, 'calls.jsonl')));
});

test('Claude Code 可停止且清理任务临时文件', windows, async t => {
  const s = setup(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'claude' });
  const id = ticket(await a.delegate('等待停止'));
  await a.until(id, 'running');
  assert.equal(read(s.calls).options.model, undefined);
  await a.stop(id);
  await a.until(id, 'stopped');
  assert.ok(!fs.existsSync(s.file(id, 'temp')));
});

test('Claude 模型目录使用无提示的 ACP 会话，等级按模型切换，过滤私有字段并按项目缓存', windows, async t => {
  const s = setup(t);
  const trace = s.env.ACP_TRACE = path.join(s.workspace, 'trace');
  const a = await s.start();
  const list = async (claudeModel, refresh) => (await a.call('list_models', { engine: 'claude', panel: a.panel,
    workspace: s.workspace, claudeModel, refresh })).structuredContent;
  const catalog = await list('opus');
  assert.ok(catalog.models.includes('provider/flash[1m]'));
  assert.ok(!catalog.models.includes('default'));
  assert.equal(catalog.currentModel, 'opus');
  assert.deepEqual(catalog.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_TOKEN/);
  assert.deepEqual((await list('sonnet')).efforts, ['high']);
  await list('opus');
  await list('sonnet', true);
  const events = fs.readFileSync(trace, 'utf8');
  assert.equal(events.match(/session\/new/g).length, 3);
  assert.equal(events.match(/session\/close/g).length, 3);
  assert.doesNotMatch(events, /session\/prompt/);
  assert.equal(s.jobs().length, 0);
});

test('Claude 推理等级独立保存、按项目继承或恢复模型默认，不支持的等级不会提交任务', windows, async t => {
  const s = setup(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'claude', claudeModel: 'opus' });
  await a.settings({ claudeEffort: 'max' });
  assert.ok((await a.settings({ claudeEffort: 'invalid' })).isError);
  assert.equal((await a.settings()).structuredContent.claudeModel, 'opus');
  const project = { panel: a.panel, workspace: s.workspace };
  const base = { paused: false, model: null, outputDirectory: null };
  const save = async changes => (await a.call('project', { ...project, action: 'save', overrides: { ...base, ...changes } })).structuredContent;
  assert.equal((await save({ claudeEffort: 'low' })).effective.claudeEffort, 'low');
  assert.equal((await save({ claudeEffort: 'default' })).effective.claudeEffort, undefined);
  assert.equal((await save({ claudeEffort: null })).saved, false);
  const client = await s.start();
  assert.equal((await client.settings()).structuredContent.claudeEffort, 'max');
  await a.settings({ claudeModel: 'sonnet' });
  const state = await a.until(ticket(await a.delegate('读取测试')), 'startup_failed');
  assert.match(state.problem, /推理等级.*未发送任务/);
  assert.equal(fs.existsSync(s.calls), false);
  await a.settings({ claudeEffort: null });
  assert.equal((await a.until(ticket(await a.delegate('执行')), 'done')).claudeEffort, undefined);
});
