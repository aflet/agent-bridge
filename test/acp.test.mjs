import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { acpEvents } from '../src/acp-events.mjs';
import { configureSession } from '../src/acp.mjs';
import { commandEvidence } from '../src/acceptance.mjs';
import { activityTracker, startupTimer } from '../src/progress.mjs';
import { scenario, ticket, read } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };

test('启动计时只记就绪前各阶段，完成或中断后冻结，保留最近五条执行活动', () => {
  let now = 5000;
  const activity = activityTracker('dsh');
  const advance = startupTimer(activity.state, () => now);
  assert.equal(activity.state.startup.stage, 'prepare');
  for (const [stage, elapsed] of [['initialize', 20.4], ['session', 200.7], ['configure', 225.5], ['ready', 228.1]]) {
    now = 5000 + elapsed;
    advance(stage);
  }
  now += 90_000;
  advance('interrupted');
  assert.deepEqual(activity.state.startup, {
    durations: { prepare: 20, initialize: 181, session: 25, configure: 2 }, totalMs: 228,
  });
  assert.equal(activity.state.events.length, 0);
  for (let i = 0; i < 6; i++) activity.observe({ type: 'tool_use', callID: String(i) });
  assert.equal(activity.state.events.length, 5);
  const failed = {};
  const partial = startupTimer(failed, () => now);
  now += 12;
  partial('interrupted');
  assert.deepEqual(failed.startup, { stage: 'prepare', durations: { prepare: 12 }, totalMs: 12 });
});

test('ACP 仅合并当前会话、主智能体、同一回复中的文本片段，保留标签、换行和空格', () => {
  const activity = activityTracker();
  const events = acpEvents('main', activity.observe);
  const chunk = (text, messageId, sessionId = 'main', extra) => events.update({ sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId, ...extra } });
  chunk('[SUCCESS] 过早的结论');
  events.update({ sessionId: 'main', update: { sessionUpdate: 'tool_call', toolCallId: 'one', title: 'Read' } });
  assert.equal(events.report().text, '');
  chunk('x'.repeat(32769), 'first');
  assert.equal(events.report().tooLong, true);
  chunk('[SUCC', 'last');
  chunk('[ERROR] wrong session', 'other', 'another');
  chunk('subagent', 'another', 'main', { _meta: { claudeCode: { parentToolUseId: 'child' } } });
  chunk('ESS]', 'last');
  chunk(' ', 'last');
  chunk('中文', 'last');
  chunk('\n', 'last');
  chunk('[CHECK] 核对完成', 'last');
  assert.deepEqual(events.report(), { text: '[SUCCESS] 中文\n[CHECK] 核对完成', tooLong: false });
  events.update({ sessionId: 'main', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE' } } });
  assert.equal(events.report().text, '');
  assert.doesNotMatch(JSON.stringify(activity.state), /PRIVATE|wrong session|中文|subagent/);
});

test('ACP 关联交错的工具调用，退出码缺失时禁止推断成功，丢弃未知、重复完成事件', () => {
  const activity = activityTracker();
  const proof = commandEvidence(['one', 'two', 'three', 'four'].map(target => ({ target, kind: 'command' })));
  const events = acpEvents('s', event => { activity.observe(event); proof.observe(event); });
  const send = (toolCallId, patch, sessionUpdate = 'tool_call_update') =>
    events.update({ sessionId: 's', update: { sessionUpdate, toolCallId, ...patch } });
  for (const [id, title] of [['one', 'pwsh'], ['two', 'Bash'], ['three', 'shell'], ['four', 'custom title']]) {
    send(id, { title, status: 'pending', kind: 'execute' }, 'tool_call');
    send(id, { rawInput: { command: id }, status: 'in_progress' });
  }
  send('two', { status: 'completed', rawOutput: { metadata: { metadata: { exit: 0 } } } });
  send('one', { status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'PRIVATE\n[exit code: 7]' } }] });
  send('three', { status: 'completed', rawOutput: 'success\n[exit code: 0]' });
  send('four', { status: 'failed' });
  send('four', { status: 'completed', rawOutput: { exitCode: 0 } });
  send('unknown', { status: 'completed', rawOutput: { exitCode: 0 } });
  assert.equal(proof.results.get('one').status, 'failed');
  assert.equal(proof.results.get('two').status, 'passed');
  assert.equal(proof.results.get('three').status, 'unverified');
  assert.equal(proof.results.get('four').status, 'failed');
  assert.equal(activity.state.tools, 4);
  assert.doesNotMatch(JSON.stringify(activity.state), /PRIVATE|custom title/);
});

test('ACP 先选择模型再使用刷新后的推理选项，配置回读不一致时中止', async () => {
  const changes = [];
  const created = { sessionId: 's', configOptions: [{ id: 'mode', currentValue: 'build' }, { id: 'model', currentValue: 'old' }] };
  const job = { engine: 'opencode', model: 'lab/a/b#max' };
  await configureSession(job, created, async (method, { sessionId, configId, value }) => {
    assert.equal(method, 'session/set_config_option');
    assert.equal(sessionId, 's');
    changes.push([configId, value]);
    return { configOptions: [{ id: 'model', currentValue: 'lab/a/b' },
      { id: 'effort', currentValue: configId === 'model' ? 'low' : value }] };
  });
  assert.deepEqual(changes, [['model', 'lab/a/b'], ['effort', 'max']]);
  await assert.rejects(configureSession(job, created, async () => created), /未发送任务/);
  await assert.rejects(configureSession(job, { sessionId: 's' }), /未发送任务/);
});

test('ACP 不兼容协议或模型设置未生效时不发送计划，不走备用命令', windows, async t => {
  const s = scenario(t);
  for (const [variable, value] of [['ACP_VERSION', '2'], ['ACP_REJECT_OPTION', '1']]) {
    s.env.ACP_TRACE = path.join(s.data, variable);
    s.env[variable] = value;
    const a = await s.start();
    await a.settings({ enabled: true, model: 'fake/b' });
    const state = await a.until(ticket(await a.delegate('绝不转交')), 'startup_failed');
    assert.match(state.problem, /ACP/);
    const startup = state.activity.startup;
    assert.equal(startup.stage, variable === 'ACP_VERSION' ? 'initialize' : 'configure');
    assert.equal(startup.totalMs, Object.values(startup.durations).reduce((a, b) => a + b));
    assert.equal(startup.since, undefined);
    assert.doesNotMatch(fs.readFileSync(s.env.ACP_TRACE, 'utf8'), /session\/prompt/);
    assert.ok(!fs.existsSync(path.join(s.workspace, 'calls.jsonl')));
    delete s.env[variable];
    await a.close();
  }
});

test('ACP 默认拒绝额外授权并关闭会话，无人值守也不会同意永久权限', windows, async t => {
  const s = scenario(t);
  s.env.ACP_PERMISSION = '1';
  s.env.ACP_TRACE = path.join(s.data, 'trace');
  const a = await s.start();
  await a.settings({ enabled: true });
  const done = await a.until(ticket(await a.delegate('权限检查')), 'done');
  assert.equal(done.summary, '[SUCCESS] 权限已拒绝');
  const { durations, totalMs, stage } = done.activity.startup;
  assert.deepEqual(Object.keys(durations), ['prepare', 'initialize', 'session', 'configure']);
  assert.equal(stage, undefined);
  assert.equal(totalMs, Object.values(durations).reduce((a, b) => a + b));
  assert.match(fs.readFileSync(s.env.ACP_TRACE, 'utf8'), /session\/prompt\nsession\/close\n$/);
});

test('ACP 只有 end_turn 才允许采用报告，超限、拒绝、取消都清空草稿', windows, async t => {
  const s = scenario(t);
  for (const reason of ['max_tokens', 'max_turn_requests', 'refusal', 'cancelled']) {
    s.env.ACP_STOP_REASON = reason;
    const a = await s.start();
    await a.settings({ enabled: true });
    const failed = await a.until(ticket(await a.delegate('模拟结束状态')), 'failed');
    assert.ok(failed.problem.includes(reason));
    assert.doesNotMatch(JSON.stringify(failed), /premature/);
    await a.close();
  }
});

test('ACP 停止只取消当前会话，每个任务至多一次 prompt，关闭后释放队列', windows, async t => {
  const s = scenario(t);
  s.env.ACP_TRACE = path.join(s.data, 'trace');
  const a = await s.start();
  await a.settings({ enabled: true });
  const id = ticket(await a.delegate('wait cancel'));
  await a.until(id, 'running');
  await a.stop(id);
  await a.until(id, 'stopped');
  assert.deepEqual(fs.readFileSync(s.env.ACP_TRACE, 'utf8').trim().split('\n'),
    ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'session/cancel', 'session/close']);
  assert.equal(read(s.file(id, 'result.json')).summary, '');
  assert.equal(fs.existsSync(s.file(id, 'temp')), false);
});

test('ACP 建会话卡住时可停止，忽略取消的引擎也能释放工作区', windows, async t => {
  const s = scenario(t);
  for (const stage of ['setup', 'cancel']) {
    const trace = path.join(s.data, stage);
    s.env.ACP_STALL = stage;
    s.env.ACP_TRACE = trace;
    const a = await s.start();
    await a.settings({ enabled: true });
    const request = await a.call('execute_plan', { workspace: s.workspace, requestId: crypto.randomUUID(),
      plan: { goal: 'wait timeout', steps: ['等待停止'] } });
    const id = ticket(request);
    const deadline = Date.now() + 10_000;
    const target = stage === 'setup' ? 'session/new' : 'session/prompt';
    while (Date.now() < deadline && (!fs.existsSync(trace) || !fs.readFileSync(trace, 'utf8').includes(target))) await delay(80);
    assert.ok(fs.readFileSync(trace, 'utf8').includes(target));
    if (stage === 'setup') {
      const live = (await a.status(id)).activity.startup;
      assert.equal(live.stage, 'session');
      assert.ok(live.since > 0);
      assert.deepEqual(Object.keys(live.durations), ['prepare', 'initialize']);
      assert.equal(live.totalMs, undefined);
    }
    await a.stop(id);
    const stopped = await a.until(id, 'stopped');
    const timing = stopped.activity.startup;
    assert.ok(Number.isInteger(timing.totalMs));
    assert.equal(timing.stage, stage === 'setup' ? 'session' : undefined);
    assert.deepEqual(timing, read(s.file(id, 'result.json')).activity.startup);
    const records = fs.readFileSync(s.file(id, 'opencode.log'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(records.at(-1).startup, timing);
    const methods = fs.readFileSync(trace, 'utf8');
    if (stage === 'setup') assert.doesNotMatch(methods, /session\/prompt/);
    else assert.match(methods, /session\/cancel/);
    assert.ok(!fs.existsSync(s.file(id, 'temp')));
    await a.close();
  }
});
