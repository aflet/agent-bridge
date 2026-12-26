import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario, read } from './helpers.mjs';

const request = (workspace, conversationId = randomUUID()) => ({
  workspace, conversationId, requestId: randomUUID(), plan: { goal: '交付文件', steps: ['按方案执行'] },
});
async function prompt(client, args) {
  const result = await client.rawCall('execute_plan', args);
  assert.equal(result.structuredContent?.status, 'awaiting_confirmation', result.content[0].text);
  assert.equal(result.structuredContent.choice, undefined);
  const { ticket } = result.structuredContent;
  assert.ok(result.structuredContent.message.includes('AB-' + ticket.slice(0, 12)));
  const state = await client.status(ticket);
  assert.equal(state.status, 'awaiting_confirmation');
  assert.ok(!JSON.stringify(result).includes(state.choice.token));
  return { ticket, choice: state.choice, binding: { ticket, token: state.choice.token } };
}

test('聊天委托等用户确认，跨进程只执行一次，下一次重新带出项目和全局的默认项', async t => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/a#max', dshEffort: 'high' });
  const args = request(s.workspace);
  await a.call('project', { action: 'save', panel: a.panel, workspace: s.workspace,
    overrides: { engine: 'dsh', paused: false, model: null, outputDirectory: null } });
  await a.call('conversation', { action: 'save', panel: a.panel, workspace: s.workspace,
    conversationId: args.conversationId, overrides: { engine: 'claude', claudeModel: 'opus', claudeEffort: 'low' } });
  const saved = () => ['engine.json', 'model.json', 'harness.json', 'conversations/' + args.conversationId + '.json',
    ...fs.readdirSync(path.join(s.data, 'projects')).map(file => 'projects/' + file)]
    .map(file => fs.readFileSync(path.join(s.data, file), 'utf8'));
  const before = saved();
  const { ticket, choice, binding } = await prompt(a, args);
  assert.equal(choice.source, 'project');
  assert.equal(choice.engine, 'dsh');
  assert.equal(choice.defaults.dsh.effort, 'high');
  assert.deepEqual(choice.defaults.opencode, { engine: 'opencode', model: 'fake/a', effort: 'max' });
  assert.equal(choice.saved.engine, 'claude');
  const waiting = b.rawCall('await_result', { ticket });
  assert.deepEqual((await prompt(b, args)).binding, binding);
  const replay = { ...args, plan: { ...args.plan, checks: ['重发时追加的要求'] } };
  assert.deepEqual((await prompt(b, replay)).binding, binding);
  await delay(450);
  assert.deepEqual(s.jobs(), []);
  assert.deepEqual(s.attachments(), []);
  const selection = { engine: 'opencode', model: 'fake/b', effort: 'max' };
  const confirm = { ...binding, action: 'confirm', selection };
  const submissions = await Promise.all([a, b].map(client => client.rawCall('execution_choice', confirm)));
  assert.equal(submissions.filter(r => r.structuredContent?.status === 'accepted').length, 1);
  assert.equal(submissions.filter(r => r.isError).length, 1);
  assert.deepEqual(s.jobs(), [ticket]);
  const task = read(s.file(ticket, 'task.json'));
  assert.equal(task.engine, 'opencode');
  assert.equal(task.model, 'fake/b#max');
  assert.equal(task.claudeEffort, undefined);
  assert.equal(task.configSource, 'once');
  assert.equal(task.conversationId, args.conversationId);
  assert.doesNotMatch(task.plan, /重发时追加的要求/);
  assert.equal((await waiting).structuredContent.status, 'done');
  assert.deepEqual(saved(), before);
  const next = await prompt(a, request(s.workspace, args.conversationId));
  assert.notEqual(next.ticket, ticket);
  assert.equal(next.choice.engine, 'dsh');
  assert.deepEqual(next.choice.defaults, choice.defaults);
  assert.deepEqual(s.jobs(), [ticket]);
});

test('同一项目两窗口复用请求号时分开确认，取消、无效选择和过期都不会启动', async t => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/a' });
  const first = request(s.workspace);
  const second = { ...first, conversationId: randomUUID() };
  const one = await prompt(a, first);
  const two = await prompt(a, second);
  assert.equal(one.choice.source, 'global');
  assert.equal(one.choice.defaults.opencode.model, 'fake/a');
  assert.notEqual(one.ticket, two.ticket);
  assert.notEqual(one.binding.token, two.binding.token);
  const status = await a.rawCall('job_status', { execution: second });
  assert.equal(status.structuredContent.ticket, two.ticket);
  const confirm = { ...one.binding, action: 'confirm', selection: one.choice.defaults.opencode };
  assert.ok((await a.rawCall('execution_choice', { ...confirm, ticket: two.ticket })).isError);
  assert.ok((await a.rawCall('execution_choice', { ...confirm, selection: { engine: 'dsh', model: '', effort: 'xhigh' } })).isError);
  const waiting = a.rawCall('await_result', { ticket: one.ticket });
  await a.rawCall('execution_choice', { ...one.binding, action: 'cancel' });
  assert.equal((await waiting).structuredContent.status, 'stopped');
  assert.equal((await a.rawCall('execute_plan', first)).structuredContent.status, 'cancelled');
  assert.ok((await a.rawCall('execution_choice', confirm)).isError);
  assert.equal((await a.status(two.ticket)).status, 'awaiting_confirmation');
  const file = path.join(s.data, 'execution-choices', two.ticket + '.json');
  fs.writeFileSync(file, JSON.stringify({ ...read(file), expiresAt: 0 }));
  assert.ok((await a.rawCall('execution_choice', { ...confirm, ...two.binding })).isError);
  assert.match((await a.status(two.ticket)).problem, /过期/);
  assert.deepEqual(s.jobs(), []);
});

test('失败后重试也先选配置，取消后允许重新打开，旧卡失效，暂停后无法确认', async t => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true, engine: 'opencode', model: 'fake/a' });
  const ticket = randomUUID();
  fs.mkdirSync(path.dirname(s.file(ticket, 'task.json')), { recursive: true });
  fs.writeFileSync(s.file(ticket, 'task.json'), JSON.stringify({
    workspace: s.workspace, plan: '原方案', engine: 'claude', claudeModel: 'opus', createdAt: Date.now(),
  }));
  fs.writeFileSync(s.file(ticket, 'result.json'), JSON.stringify({ status: 'startup_failed' }));
  const retry = async () => (await a.rawCall('job_retry', { ticket })).structuredContent;
  const first = await retry();
  assert.equal(first.status, 'awaiting_confirmation');
  assert.equal(first.choice.engine, 'opencode');
  assert.equal(first.choice.previous.model, 'opus');
  const binding = { ticket: first.ticket, token: first.choice.token };
  await a.rawCall('execution_choice', { ...binding, action: 'cancel' });
  const second = await retry();
  assert.notEqual(second.choice.token, binding.token);
  const decision = { ...binding, action: 'confirm', selection: first.choice.defaults.opencode };
  assert.ok((await a.rawCall('execution_choice', decision)).isError);
  await a.settings({ enabled: false });
  assert.ok((await a.rawCall('execution_choice', { ...decision, token: second.choice.token })).isError);
  assert.deepEqual(s.jobs(), [ticket]);
});
