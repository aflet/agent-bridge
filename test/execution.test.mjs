import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario, read, ticket } from './helpers.mjs';
import { activityTracker } from '../src/progress.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
async function control(client, name, args = {}) {
  const result = await client.call(name, { panel: client.panel, ...args });
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}
const tasks = (client, limit) => control(client, 'tasks', { limit });
const project = (client, workspace, action = 'read', overrides) =>
  control(client, 'project', { workspace, action, overrides });
const jobCalls = (s) => fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const inherit = { paused: false, model: null, outputDirectory: null };

test('活动摘要限制为五条，合并同一工具调用并忽略未知事件和原始内容', () => {
  const tracker = activityTracker();
  assert.equal(tracker.observe({ type: 'ignored' }), false);
  tracker.observe({ type: 'step_start' });
  tracker.observe({ type: 'step_finish' });
  tracker.observe({ type: 'step_finish' });
  for (let i = 0; i < 10; i++) {
    tracker.observe({ type: 'tool_use', part: { callID: i + 'x', tool: 'bash', state: { input: 'private data' } } });
    tracker.observe({ type: 'tool_use', part: { callID: i + 'x', tool: 'bash', state: { status: 'completed' } } });
  }
  assert.equal(tracker.state.steps, 2);
  assert.equal(tracker.state.tools, 10);
  assert.equal(tracker.state.events.length, 5);
  assert.equal(tracker.state.current, '运行命令完成');
  assert.doesNotMatch(JSON.stringify(tracker.state), /private data/);
});

test('真实子进程的进度在 MCP 重连后可恢复，终态保留统计及结果', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const id = ticket(await a.delegate('wait progress'));
  await a.until(id, 'running');
  for (let i = 0; i < 60 && (await a.status(id)).activity?.tools !== 2; i++) await delay(100);
  const snapshot = await a.status(id);
  assert.equal(snapshot.activity.current, '编辑文件');
  assert.equal(snapshot.activity.steps, 2);
  assert.equal(snapshot.activity.tools, 2);
  assert.equal(snapshot.activity.events.length, 5);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_/);
  assert.doesNotMatch(fs.readFileSync(s.file(id, 'progress.json'), 'utf8'), /PRIVATE_/);
  await a.close();
  const b = await s.start();
  assert.deepEqual((await b.status(id)).activity, snapshot.activity);
  assert.equal((await tasks(b)).items[0].activity.current, '编辑文件');
  s.release();
  const finished = await b.until(id, 'done');
  assert.equal(finished.activity.tools, 2);
  assert.equal(finished.summary, '[SUCCESS] 中文结果');
  assert.equal((await tasks(b)).items.length, 0);
  assert.equal((await control(b, 'history')).items[0].activity.steps, 2);
});

test('项目采用规范工作目录，覆盖与继承分开保存，重启后继续生效且不会写入项目', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const other = path.join(s.workspace, '子项目');
  fs.mkdirSync(other);
  await a.settings({ enabled: true, model: 'fake/a', outputDirectory: '全局' });
  const custom = { ...inherit, model: 'fake/b', outputDirectory: '专属' };
  const saved = await project(a, s.workspace + '\\.', 'save', custom);
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.overrides, custom);
  assert.deepEqual(fs.readdirSync(s.workspace), ['子项目']);
  assert.equal((await project(a, other)).effective.model, 'fake/a');
  await a.close();
  const b = await s.start();
  const [one, two] = (await Promise.all([
    b.delegate('项目任务'), b.call('delegate', { workspace: other, plan: '子项目任务' }),
  ])).map(ticket);
  await Promise.all([one, two].map((id) => b.until(id, 'done')));
  const own = read(s.file(one, 'task.json'));
  const child = read(s.file(two, 'task.json'));
  assert.equal(own.model, 'fake/b');
  assert.equal(own.outputDirectory, path.join(s.workspace, '专属'));
  assert.equal(child.model, 'fake/a');
  assert.equal(child.outputDirectory, path.join(other, '全局'));
  const list = (await control(b, 'project', { action: 'list' })).projects;
  assert.equal(list.length, 2);
  assert.equal(list.filter((p) => p.saved).length, 1);
  await project(b, s.workspace, 'save', { ...inherit, model: '' });
  await b.settings({ outputDirectory: '新的全局' });
  const explicit = (await project(b, s.workspace)).effective;
  assert.equal(explicit.model, '');
  assert.equal(explicit.outputDirectory, '新的全局');
  assert.equal((await project(b, s.workspace, 'reset')).effective.model, 'fake/a');
  assert.equal((await project(b, s.workspace)).saved, false);
});

test('全局关闭、项目暂停、无效项目路径和错误的模型均不会启动任务', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await project(a, s.workspace, 'save', { ...inherit, model: 'fake/b' });
  assert.equal(ticket(await a.delegate('全局关闭')), null);
  await a.settings({ enabled: true });
  await project(a, s.workspace, 'save', { ...inherit, paused: true });
  assert.equal(ticket(await a.delegate('项目暂停')), null);
  for (const args of [{ workspace: 'relative' }, { workspace: s.workspace, overrides: { ...inherit, model: 'bad' } }]) {
    const invalid = await a.call('project', { panel: a.panel, action: 'save', overrides: inherit, ...args });
    assert.equal(invalid.isError, true);
  }
  assert.equal((await project(a, s.workspace)).overrides.paused, true);
  assert.equal(s.jobs().length, 0);
});

test('跨服务共用上限，排队重试去重，取消不启动 CLI，原服务断开后仍按顺序执行', windows, async (t) => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  assert.equal((await tasks(a)).limit, 3);
  await tasks(a, 1);
  await a.settings({ enabled: true, model: 'fake/a' });
  const first = ticket(await a.delegate('wait first'));
  await a.until(first, 'running');
  const queued = await b.delegate('wait second', 'stable-queued');
  assert.match(queued.content[0].text, /队列/);
  const second = ticket(queued);
  assert.equal(ticket(await a.delegate('wait second', 'stable-queued')), second);
  const third = ticket(await a.delegate('wait third'));
  assert.equal((await b.status(second)).position, 1);
  assert.equal((await b.status(third)).position, 2);
  assert.equal(s.attachments().length, 1);
  assert.equal(jobCalls(s).length, 1);
  await a.stop(third);
  assert.equal((await b.until(third, 'stopped')).cancelledBeforeStart, true);
  await project(b, s.workspace, 'save', { ...inherit, model: 'fake/b' });
  await a.close();
  await b.close();
  const c = await s.start();
  assert.equal((await tasks(c)).limit, 1);
  await c.stop(first);
  await c.until(first, 'stopped');
  await c.until(second, 'running');
  const calls = jobCalls(s);
  assert.deepEqual(calls.map((row) => row.plan), ['wait first', 'wait second']);
  assert.ok(calls[1].args.includes('fake/a'));
  s.release();
  await c.until(second, 'done');
  assert.deepEqual(s.attachments(), []);
});

test('并发竞争不超额，调低上限不打断现有任务，批量停止只影响所选任务', windows, async (t) => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  await a.settings({ enabled: true });
  await tasks(a, 2);
  const folders = [s.workspace, s.newWorkspace(), s.newWorkspace(), s.newWorkspace()];
  const callCount = () => folders.filter((folder) => fs.existsSync(path.join(folder, 'calls.jsonl'))).length;
  await Promise.all([a, b, b, a].map((client, i) => client.call('delegate',
    { workspace: folders[i], plan: 'wait parallel ' + i })));
  const view = await tasks(b);
  const running = view.items.filter((item) => item.status !== 'queued');
  const queued = view.items.filter((item) => item.status === 'queued');
  assert.equal(running.length, 2);
  assert.equal(queued.length, 2);
  await Promise.all(running.map((item) => b.until(item.ticket, 'running')));
  assert.equal(callCount(), 2);
  await tasks(a, 1);
  const stop = await control(b, 'jobs_stop', {
    tickets: [queued[1].ticket, running[0].ticket, running[0].ticket, randomUUID()],
  });
  assert.equal(stop.results.filter((item) => item.requested).length, 2);
  assert.equal(stop.results.length, 3);
  await a.until(queued[1].ticket, 'stopped');
  await a.until(running[0].ticket, 'stopped');
  assert.equal((await b.status(running[1].ticket)).status, 'running');
  assert.equal((await b.status(queued[0].ticket)).status, 'queued');
  await tasks(b, 2);
  await a.until(queued[0].ticket, 'running');
  assert.equal(callCount(), 3);
  s.release();
  await b.until(queued[0].ticket, 'done');
  await b.until(running[1].ticket, 'done');
});

test('并发上限被占用只重试同一次文件替换，持续占用则保留旧值并清理临时文件', windows, async (t) => {
  const s = scenario(t, { busyLimit: true });
  const a = await s.start();
  assert.equal((await tasks(a, 2)).limit, 2);
  assert.equal((await tasks(a, 1)).limit, 1);
  const rejected = await a.call('tasks', { panel: a.panel, limit: 3 });
  assert.equal(rejected.isError, true);
  assert.equal((await tasks(a)).limit, 1);
  const attempts = fs.readFileSync(path.join(s.data, 'limit-attempts'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(attempts.slice(0, 4).map(row => row.code), ['EPERM', 'EBUSY', 'EACCES', undefined]);
  assert.equal(new Set(attempts.slice(0, 4).map(row => row.from)).size, 1);
  assert.ok(attempts.slice(0, 4).every(row => row.previous === 2));
  assert.equal(attempts.length, 10);
  assert.ok(attempts.slice(4).every(row => row.previous === 1));
  assert.ok(!fs.readdirSync(s.data).some(name => name.endsWith('.tmp')));
  assert.deepEqual(s.jobs(), []);
});

test('管理工具校验面板身份、并发范围及空选择', windows, async (t) => {
  const a = await scenario(t).start();
  for (const name of ['project', 'tasks', 'jobs_stop']) {
    const result = await a.call(name, { panel: randomUUID(), action: 'list', tickets: [randomUUID()] });
    assert.equal(result.isError, true);
  }
  for (const limit of [0, 9, 1.5]) {
    assert.equal((await a.call('tasks', { panel: a.panel, limit })).isError, true);
  }
  assert.equal((await a.call('jobs_stop', { panel: a.panel, tickets: [] })).isError, true);
  assert.equal((await tasks(a)).limit, 3);
});

test('损坏的旧活动索引不阻塞其他任务和排队调度', windows, async (t) => {
  const s = scenario(t);
  fs.mkdirSync(path.join(s.data, 'active'));
  fs.writeFileSync(path.join(s.data, 'active', randomUUID() + '.json'), '{');
  const a = await s.start();
  await a.settings({ enabled: true });
  const id = ticket(await a.delegate('wait healthy'));
  await a.until(id, 'running');
  assert.deepEqual((await tasks(a)).items.map((item) => item.ticket), [id]);
  s.release();
  await a.until(id, 'done');
});

test('最近任务索引短暂被占用时自动重试，不重复启动任务或残留临时文件', windows, async (t) => {
  const s = scenario(t, { busyIndex: true });
  const a = await s.start();
  await a.settings({ enabled: true });
  const id = ticket(await a.delegate('索引占用'));
  await a.until(id, 'done');
  assert.equal(read(path.join(s.data, 'recent.json')).ticket, id);
  assert.equal((await a.settings()).structuredContent.last.status, 'done');
  assert.equal(jobCalls(s).length, 1);
  assert.ok(!fs.readdirSync(s.data).some((name) => name.endsWith('.tmp')));
});
