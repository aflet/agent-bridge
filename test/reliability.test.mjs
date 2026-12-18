import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { plugin, read, scenario, ticket } from './helpers.mjs';
import { activityTracker } from '../src/progress.mjs';
import { inactivity } from '../src/activity-view.mjs';
import { cleanupScratch, createScratch, loadJob } from '../src/jobs.mjs';
import { admission } from '../src/queue.mjs';
import { evaluateReport } from '../src/outcome.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const version = read(path.join(plugin, 'plugin.json')).version;
const calls = (folder) => fs.readFileSync(path.join(folder, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
async function panel(a, name, params = {}) {
  const res = await a.call(name, { panel: a.panel, ...params });
  assert.ok(!res.isError, res.content[0].text);
  return res.structuredContent;
}

test('真实 shell 事件的非零退出码优先于 completed，恢复后仍显示成功', () => {
  const tracker = activityTracker();
  for (const metadata of [{ metadata: { exit: 1 } }, { exit: 2 }, { exitCode: '3' }, { metadata: { exitCode: -1 } }]) {
    tracker.observe({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', metadata } } });
    assert.equal(tracker.state.current, '运行命令失败');
  }
  tracker.observe({ type: 'tool_use', part: { tool: 'bash', state: { status: 'completed', metadata: { exit: 0 } } } });
  assert.equal(tracker.state.current, '运行命令完成');
});

test('无活动提醒只看真实执行事件，五分钟触发，排队和终态不提醒', () => {
  const job = { status: 'running', activity: { startedAt: 100, lastEventAt: 900 }, updatedAt: 300_899 };
  assert.equal(inactivity(job, 300_899), '');
  assert.match(inactivity(job, 300_900), /5 分.*无新活动/);
  for (const status of ['queued', 'stopping', 'stopped', 'done', 'failed', 'unknown']) {
    assert.equal(inactivity({ ...job, status }, 600_900), '');
  }
  assert.match(inactivity({ status: 'starting', activity: { startedAt: 10 } }, 300_010), /无新活动/);
});

test('单次交接保留禁止项与交付要求，卡片查询不追加任务，临时目录只清理本任务', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const tools = (await a.client.listTools()).tools;
  for (const name of ['opencode_job_status', 'opencode_job_retry', 'opencode_tasks', 'opencode_history', 'opencode_self_check']) {
    assert.deepEqual(tools.find((tool) => tool.name === name)._meta.ui.visibility, ['app']);
  }
  for (const file of ['rules/opencode-delegation.md', 'skills/opencode-execute/SKILL.md']) {
    const rule = fs.readFileSync(path.join(plugin, file), 'utf8');
    assert.match(rule, /调用一次/);
    assert.match(rule, /结束本轮/);
    assert.match(rule, /不要轮询/);
  }
  const settings = (await a.settings({ enabled: true })).structuredContent;
  assert.equal(settings.pluginVersion, version);
  const output = path.join(s.workspace, 'opencode-output');
  fs.mkdirSync(output);
  const userFile = path.join(output, '_已有文件.md');
  fs.writeFileSync(userFile, 'keep');
  const plan = 'probe scratch file\n交付独立 文件.html，不要解释，不写测试代码。';
  const id = ticket(await a.delegate(plan, 'one-request'));
  const state = await a.until(id, 'done');
  for (let i = 0; i < 3; i++) assert.equal((await a.status(id)).status, 'done');
  const notes = fs.readFileSync(s.file(id, 'plan.md'), 'utf8');
  assert.ok(notes.startsWith(plan));
  assert.match(notes, /禁止生成、编写或修改测试代码，包括临时测试页和测试脚本/);
  assert.match(notes, /OPENCODE_TASK_TEMP/);
  assert.match(notes, /禁止按前缀或通配符/);
  assert.match(notes, /\[FILE\]/);
  assert.equal(calls(s.workspace).length, 1);
  const [call] = calls(s.workspace);
  assert.equal(call.temp, s.file(id, 'temp'));
  assert.equal(call.temp, call.winTemp);
  assert.equal(call.temp, call.tmp);
  assert.equal(fs.existsSync(call.temp), false);
  assert.equal(fs.existsSync(s.file(id, 'temp-owner.json')), false);
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep');
  assert.equal(state.pluginVersion, version);
  assert.deepEqual(state.artifacts, [path.join(output, '独立 文件.html')]);
  assert.doesNotMatch(state.summary, /交付完毕/);
  assert.equal((await panel(a, 'history')).items[0].pluginVersion, version);
  assert.equal(read(s.file(id, 'task.json')).pluginVersion, version);
  assert.equal(s.jobs().length, 1);
});

test('退出码 0 不能掩盖明确失败、缺少最终报告、未交付和空文件，修复后的工具错误可恢复', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const cases = [
    ['start-only', 'unknown'], ['explicit-error', 'failed'], ['write-error', 'unknown'],
    ['shell-failed', 'unknown'], ['unfinished', 'unknown'], ['no-file', 'unknown'],
    ['missing', 'failed'], ['empty', 'failed'], ['recovered', 'done'],
  ];
  for (const [name, expected] of cases) {
    const id = ticket(await a.delegate('probe ' + name));
    const state = await a.until(id);
    assert.equal(state.status, expected, name + ' ' + JSON.stringify(state));
    assert.equal(state.exitCode, 0);
    if (name === 'shell-failed') assert.equal(state.activity.current, '运行命令失败');
    if (name === 'recovered') assert.equal(state.summary, '[SUCCESS] 已修复');
    if (expected === 'failed') assert.equal(state.canRetry, true);
    if (expected !== 'done') assert.ok(state.problem);
    assert.equal(fs.existsSync(s.file(id, 'temp')), false);
  }
  assert.equal(calls(s.workspace).length, cases.length);
});

test('最终报告识别中英文标记，警告或临时文件不能独立证明完成', () => {
  const job = { plan: '修改项目', directory: process.cwd() };
  for (const message of ['[错误] 缺文件', '**[ERROR]** 失败', '错误：未完成', '- [ERROR] 失败']) {
    assert.equal(evaluateReport(job, message, true).status, 'failed');
  }
  for (const message of ['[WARNING] 未检查', '处理中', '[SUCCESS] ', '[SUCCESS] 已交付\n[FILE] .\\temp']) {
    assert.equal(evaluateReport(job, message, true).status, 'unknown');
  }
  assert.equal(evaluateReport(job, '[成功] 完成\n[警告] 无真实环境', true).status, 'done');
  assert.equal(evaluateReport(job, '[SUCCESS] 完成', false).status, 'unknown');
  assert.equal(evaluateReport({ ...job, plan: '只输出完整 HTML 文件' }, '[SUCCESS] 完成', true).status, 'unknown');
  assert.equal(evaluateReport({ ...job, plan: '修复 src/server.mjs。执行回归测试' }, '[SUCCESS] 已修复', true).status, 'done');
});

test('Harness 内联报告的无产物声明不算文件路径，也不替代完成凭据', () => {
  const job = { engine: 'dsh', reviewOwner: 'antigravity', plan: '只读核对输入', directory: process.cwd() };
  const receipt = '[FILE] 本次无独立交付文件（按约束未创建或修改任何文件，报告直接内联输出）。';
  const success = '[SUCCESS] 已核对输入';
  for (const line of [receipt, '[FILE] 无', '[产物] 没有交付物', '[FILE] None', '[FILE] No standalone files.']) {
    assert.deepEqual(evaluateReport(job, success + '\n' + line, true), { status: 'done', summary: success });
  }
  assert.equal(evaluateReport(job, receipt, true).status, 'unknown');
  assert.equal(evaluateReport(job, success + '\n' + receipt + '\n[ERROR] 读取失败', true).status, 'failed');
  for (const bad of ['', '无（创建失败）', '无.txt', 'none/out.txt', '没有找到文件', 'no files (missing)']) {
    const result = evaluateReport(job, success + '\n' + receipt + '\n[FILE] ' + bad, true);
    assert.equal(result.status, 'unknown');
    assert.match(result.problem, /绝对路径/);
  }
  assert.equal(evaluateReport({ ...job, fileDelivery: true }, success + '\n' + receipt, true).status, 'unknown');
});

test('排队只占用可执行任务的名额，共用资源先到先执行', () => {
  const tasks = [
    { ticket: 'a', resources: ['project1', 'out'], admitted: true },
    { ticket: 'b', resources: ['project1', 'other'] },
    { ticket: 'c', resources: ['project2', 'out'] },
    { ticket: 'd', resources: ['project3'] },
    { ticket: 'e', resources: ['project3'] },
  ];
  assert.equal(admission(tasks, 'b', 3).conflict, true);
  assert.equal(admission(tasks, 'c', 3).conflict, true);
  assert.equal(admission(tasks, 'd', 2).position, 0);
  assert.equal(admission(tasks, 'e', 3).conflict, true);
  assert.equal(admission(tasks.slice(1), 'b', 1).position, 0);
});

test('跨服务同项目和共用产物目录互斥，不阻挡后续独立项目，取消后无临时文件残留', windows, async (t) => {
  const s = scenario(t);
  const [a, b] = await Promise.all([s.start(), s.start()]);
  const shared = s.newWorkspace();
  const other = s.newWorkspace();
  await a.settings({ enabled: true });
  const first = ticket(await a.delegate('wait scratch one'));
  await a.until(first, 'running');
  assert.ok(fs.existsSync(s.file(first, 'temp/_intermediate.txt')));
  const second = ticket(await b.delegate('wait scratch two'));
  await panel(a, 'project', { action: 'save', workspace: shared,
    overrides: { paused: false, model: null, outputDirectory: path.join(s.workspace, 'opencode-output') } });
  const third = ticket(await b.call('delegate', { workspace: shared, plan: 'wait shared' }));
  for (const id of [second, third]) {
    assert.equal((await b.until(id, 'queued')).conflict, true);
    assert.equal(fs.existsSync(s.file(id, 'temp')), false);
  }
  const fourth = ticket(await b.call('delegate', { workspace: other, plan: 'wait scratch other' }));
  await a.until(fourth, 'running');
  assert.notEqual(calls(other)[0].temp, calls(s.workspace)[0].temp);
  assert.equal(calls(s.workspace).length, 1);
  await a.stop(third);
  await b.until(third, 'stopped');
  assert.equal(fs.existsSync(path.join(shared, 'calls.jsonl')), false);
  await b.stop(first);
  await a.until(first, 'stopped');
  assert.equal(fs.existsSync(s.file(first, 'temp')), false);
  await a.until(second, 'running');
  assert.equal(calls(s.workspace).length, 2);
  s.release();
  await Promise.all([second, fourth].map((id) => a.until(id, 'done')));
});

test('排队转运行时进度文件连续被占用，只重试原子写入，每个任务只启动一次', windows, async (t) => {
  const s = scenario(t, { busyProgress: true });
  const a = await s.start();
  await a.settings({ enabled: true });
  const first = ticket(await a.delegate('wait first'));
  await a.until(first, 'running');
  const second = ticket(await a.delegate('second'));
  await a.until(second, 'queued');
  s.release();
  await a.until(first, 'done');
  await a.until(second, 'done');
  assert.equal(fs.readFileSync(s.file(second, 'busy-attempts'), 'utf8'), 'EPERM\nEBUSY\nEACCES\n');
  assert.deepEqual(calls(s.workspace).map((row) => row.plan), ['wait first', 'second']);
  assert.equal(fs.readdirSync(s.file(second, '')).some((file) => file.endsWith('.tmp')), false);
});

test('任务异常中断后仅回收所有权匹配的临时目录，目录被替换时保留', windows, async (t) => {
  const s = scenario(t);
  function seed() {
    const id = randomUUID();
    fs.mkdirSync(s.file(id, ''), { recursive: true });
    fs.writeFileSync(s.file(id, 'task.json'), JSON.stringify({ workspace: s.workspace, plan: '异常任务' }));
    fs.writeFileSync(s.file(id, 'decision'), 'execute');
    fs.writeFileSync(s.file(id, 'progress.json'), JSON.stringify({ status: 'running', workerPid: 0 }));
    const job = loadJob(s.file(id, ''));
    createScratch(job);
    return job;
  }
  const normal = seed();
  const replaced = seed();
  fs.renameSync(replaced.scratch, s.file(replaced.ticket, 'prior'));
  fs.mkdirSync(replaced.scratch);
  const keep = path.join(replaced.scratch, 'other.txt');
  fs.writeFileSync(keep, 'unrelated');
  assert.throws(() => cleanupScratch(replaced), /已改变/);
  const a = await s.start();
  for (let i = 0; i < 80 && !fs.existsSync(replaced.result); i++) await delay(50);
  assert.equal((await a.status(normal.ticket)).status, 'unknown');
  assert.equal(fs.existsSync(normal.scratch), false);
  assert.match((await a.status(replaced.ticket)).cleanupWarning, /保留/);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'unrelated');
});

test('项目自检按工作目录读取模型，核对覆盖、继承和错误产物路径，无额外执行', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  const workspace = s.workspace;
  await a.settings({ enabled: true, model: 'fake/a' });
  fs.writeFileSync(path.join(workspace, 'project-models'), 'fixture');
  const configure = (model, outputDirectory) => panel(a, 'project', {
    action: 'save', workspace, overrides: { model, outputDirectory, paused: false },
  });
  await configure('fake/removed', 'project-models');
  const first = await panel(a, 'self_check', { workspace });
  const status = (report, id) => report.checks.find((row) => row.id === id).status;
  assert.equal(first.pluginVersion, version);
  assert.equal(status(first, 'models'), 'warning');
  assert.equal(status(first, 'workspace'), 'ok');
  assert.equal(status(first, 'output'), 'error');
  await configure('fake/project', '新建目录/子目录');
  const second = await panel(a, 'self_check', { workspace });
  assert.equal(status(second, 'models'), 'ok');
  assert.equal(status(second, 'output'), 'ok');
  assert.equal(second.project.model, 'fake/project');
  assert.equal(second.project.outputDirectory, path.join(workspace, '新建目录', '子目录'));
  await configure(null, null);
  const inherited = await panel(a, 'self_check', { workspace });
  assert.equal(inherited.project.model, 'fake/a');
  assert.equal(status(inherited, 'models'), 'warning');
  assert.deepEqual(fs.readdirSync(workspace), ['project-models']);
  assert.equal(s.jobs().length, 0);
});
